// Writing one file without a copy of the workspace, for agents and scripts: write, delete, move, and edit by pieces
// (an exact text becomes another, without sending the whole file; edits.ts). Each is a change set of one operation
// underneath (write.ts), so the same checks hold as for sync: secrets, size, the workspace's protected and rejected
// paths, an archived workspace. And the same merge: a change names the version it started from, and text changed
// elsewhere meanwhile is merged; a stale change that can't be merged fails, and nothing is overwritten.

import {
  DeleteFilesBody,
  EDITS_MAX_BYTES,
  FileDeleteBody,
  FileEditBody,
  FileMoveBody,
  FileWriteBody,
  normalizePath,
  PathError,
  textContent,
  type ChangeOp,
  type ChangeSetResult,
  type CommandOutput,
  type Conflict,
  type FileEdit,
  type FileEditResult,
  type z,
} from "@fontego/core";
import type { Context } from "../context.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import { applyEdits, EditMismatch, EditTooLarge, wellFormed } from "./edits.ts";
import { answer, operation, type WorkspaceAccess } from "../http/operation.ts";
import { WORKSPACE } from "../http/args.ts";
import { reply, type Reply } from "../http/respond.ts";
import { scopedAs, type Principal } from "../identity.ts";
import { writeChanges } from "./write.ts";

const GROUP = "Write";
const BASE = { name: "base", type: "string", to: "body.baseHash", value: "HASH", description: "Hash of the version you start from (fontego cat WORKSPACE PATH --json)" } as const;
const MESSAGE = { name: "message", short: "m", type: "string", to: "body.message", value: "TEXT", description: "What changed (the commit message)" } as const;

const written: CommandOutput = {
  kind: "lines",
  rows: "changes",
  line: "{status|map:put=Wrote,delete=Deleted} {path}{merged|if: (merged with a change made meanwhile)}{hash|if:. Its hash is now }{hash}",
  empty: "Nothing changed: it was already like that.",
};

function asPath(raw: string, what: string): string {
  try {
    return normalizePath(raw);
  } catch (e) {
    if (e instanceof PathError) throw badRequest(e.code, `${what}: ${e.message}`, e.hint);
    throw e;
  }
}

function needBase(base: string | undefined, slug: string, path: string): string {
  if (base) return base;
  throw badRequest("base_required", `Say which version of ${path} you start from.`, `Its hash: fontego cat ${slug} ${path} --json. Then add --base HASH (baseHash in the API).`);
}

/** What to do about a conflict on one file, for whoever (or whatever agent) sent it. */
function hintFor(c: Conflict, slug: string, op: ChangeOp): string {
  const reread = `Read it again (fontego cat ${slug} ${c.path} --json gives its content and hash), make your change on that version, and send its hash with --base.`;
  if (c.reason === "exists") {
    if (op.op === "move") return "Move it to another name, or delete that file first.";
    if (c.currentHash) return `To change it, read it first (fontego cat ${slug} ${c.path} --json gives its hash) and send that hash with --base.`;
    return "Choose another name.";
  }
  if (c.reason === "missing") return op.op === "put" ? "It's gone: write it again without --base to create it." : "Nothing to do: it's no longer there.";
  return reread;
}

/** Writes one operation as its own change set; a conflict comes back about that one file, with `hint` for it. */
async function commitOne(
  ctx: Context,
  me: Principal,
  workspace: WorkspaceAccess,
  op: ChangeOp,
  message: string,
  from: { client: string; agent: string | null },
  hint: (c: Conflict) => string = (c) => hintFor(c, workspace.row.slug, op),
): Promise<ChangeSetResult> {
  try {
    return await writeChanges(ctx, me, workspace, { baseCommit: null, message, ops: [op] }, from);
  } catch (e) {
    if (e instanceof ApiError && e.code === "conflict") {
      const c = (e.details as { conflicts: Conflict[] }).conflicts[0]!;
      // The change set's message for an existing file speaks of baseHash; the hint already says how, for one file.
      const message = c.reason === "exists" && op.op === "put" ? `${c.path} already exists.` : c.message;
      throw new ApiError(409, "conflict", `${message} Nothing was written.`, hint(c), e.details);
    }
    throw e;
  }
}

/** 201 when something was written, 200 when it was already so. */
const statusOf = (r: ChangeSetResult) => (r.status === "committed" ? 201 : 200);

async function writeOne(
  ctx: Context,
  me: Principal,
  workspace: WorkspaceAccess,
  op: ChangeOp,
  message: string,
  from: { client: string; agent: string | null },
): Promise<Reply<ChangeSetResult>> {
  const result = await commitOne(ctx, me, workspace, op, message, from);
  return reply(result, statusOf(result));
}

// --- Editing by pieces ---

/** How to say, in a hint, what this command takes: in the CLI's words, with the API's in brackets. */
const EDIT_FORMS = 'One edit: --old TEXT --new TEXT (old and new in the API). Several: --edits FILE (- reads stdin), a JSON list of {"old": ..., "new": ...} (edits).';

/** The edits a body asks for, in one list: one edit (old, new, all) or several (edits), never both nor neither. */
function editsOf(body: z.output<typeof FileEditBody>): FileEdit[] {
  const one = body.old !== undefined || body.new !== undefined || body.all !== undefined;
  if (body.edits && one) throw badRequest("edit_mixed", "Send one edit (old and new) or a list of them (edits), not both.", EDIT_FORMS);
  const edits = body.edits ?? (body.old !== undefined && body.new !== undefined ? [{ old: body.old, new: body.new, ...(body.all !== undefined ? { all: body.all } : {}) }] : null);
  if (!edits) {
    if (body.old !== undefined) throw badRequest("new_required", 'Say what the old text becomes: --new TEXT ("" deletes it).', EDIT_FORMS);
    throw badRequest("edit_required", "Say what to change: the old text and the new one.", EDIT_FORMS);
  }
  // From JSON, a text can hold half of a character, which could match half of one in the file and break it.
  edits.forEach((e, i) => {
    if (!wellFormed(e.old) || !wellFormed(e.new)) {
      const which = edits.length === 1 ? "The old or new text" : `The old or new text of edit ${i + 1} of ${edits.length}`;
      throw badRequest("invalid_text", `${which} holds half of a character (a lone surrogate).`, "Send whole characters: valid UTF-16, as any JSON encoder writes text.");
    }
  });
  return edits;
}

/** Why an edit's old text isn't where it should be, for whoever sent it. */
function mismatch(e: EditMismatch, edits: FileEdit[], listed: boolean, text: string, slug: string, path: string): ApiError {
  const which = edits.length === 1 ? "The old text" : `The old text of edit ${e.index + 1} of ${edits.length}`;
  const after = e.index > 0 ? " after the edits before it" : "";
  if (e.count > 1 || e.overlapping) {
    const times = e.overlapping ? "more than once, in places that overlap," : `${e.count} times`;
    const details = { index: e.index, count: e.count, ...(e.overlapping ? { overlapping: true } : {}) };
    // A list of edits says all in each edit; --all goes with --old only
    const all = listed ? `add "all": true to that edit` : "set all (--all)";
    return new ApiError(409, "edit_not_unique", `${which} appears ${times} in ${path}${after}. Nothing was written.`, `Add some of the text around it so that it appears once, or ${all} to change every one.`, details);
  }
  const details = { index: e.index, count: 0 };
  const old = edits[e.index]!.old;
  // The most common way to miss a text that is there: the file ends its lines in CRLF and the text sent in LF.
  const crlf = text.includes("\r\n") && old.includes("\n") && !old.includes("\r\n")
    ? `${path} ends its lines with CRLF (\\r\\n) and your old text with LF: send them as the file has them. `
    : "";
  return new ApiError(409, "edit_not_found", `${which} isn't in ${path}${after}. Nothing was written.`, `${crlf}Read it again (fontego cat ${slug} ${path} --json gives its content and hash) and send the text exactly as it is now.`, details);
}

// fontego write sends only UTF-8 text, and never a symlink: what isn't text goes as it is through a synced copy or the API.
const notText = (path: string, why: string) =>
  new ApiError(422, "not_text", `${path} ${why}, so it can't be edited by pieces.`, "Change it in a synced copy (fontego clone, then fontego sync), or write it whole through the API with contentBase64 (and mode, for a link).");

/** What to do about a conflict on a file being edited: always read it again, unless it's gone. */
function editHint(c: Conflict, slug: string): string {
  if (c.reason === "missing") return `It's gone: fontego log ${slug} ${c.path} says who deleted it, and fontego write ${slug} ${c.path} < FILE writes it again.`;
  return `Read it again (fontego cat ${slug} ${c.path} --json gives its content and hash) and make your edits on that version, with its hash as --base.`;
}

// --- Deleting files and folders, several in one commit ---

/** A path to delete: a folder may be written with its slash at the end (notes/old/), never the top. */
function deletePath(raw: string): string {
  return asPath(raw.replace(/\/+$/, "") || raw, "rm");
}

/** Each path once, and none inside a folder also named: that folder takes it with it. */
function outermost(paths: string[]): string[] {
  const named = new Set(paths);
  const inside = (p: string) => p.split("/").some((_, i, parts) => i > 0 && named.has(parts.slice(0, i).join("/")));
  return [...named].filter((p) => !inside(p));
}

/** Some paths, for a sentence: a, b and c; or a, b and 5 more. */
function someOf(paths: string[]): string {
  if (paths.length === 1) return paths[0]!;
  if (paths.length <= 3) return `${paths.slice(0, -1).join(", ")} and ${paths.at(-1)}`;
  return `${paths.slice(0, 2).join(", ")} and ${paths.length - 2} more`;
}

/** How to name the version deleted: for one path, its hash or the commit it was read at; for several, the commit. */
function versionForms(slug: string, paths: string[]): string {
  if (paths.length === 1) {
    return `Its hash with --base HASH (fontego cat ${slug} ${paths[0]} --json gives it; ls the folder above, for a folder), or the commit you read it at with --rev REV (the same answer gives it as rev).`;
  }
  return `The commit you read them at, with --rev REV: fontego ls ${slug} FOLDER --json gives it as rev (cat and search too).`;
}

/**
 * What changed in each folder that conflicts, since the commit they were read at: the files new there, changed or gone,
 * from one diff, so whoever deletes knows what someone else put there before trying again.
 */
async function insideFolders(ctx: Context, slug: string, rev: string, head: string, folders: string[]): Promise<Conflict[]> {
  const diff = await ctx.repos.diff(slug, rev, head);
  const under = diff.filter((c) => folders.some((f) => c.path.startsWith(`${f}/`)));
  const puts = under.filter((c) => c.status === "put").map((c) => c.path);
  const before = await ctx.repos.kinds(slug, rev, puts);
  const existed = new Set(puts.filter((_, i) => before[i]));
  return under.map((c): Conflict => {
    if (c.status === "delete") return { path: c.path, reason: "missing", currentHash: null, message: `${c.path} was deleted since.` };
    return existed.has(c.path)
      ? { path: c.path, reason: "changed", currentHash: c.hash ?? null, message: `${c.path} changed since.` }
      : { path: c.path, reason: "exists", currentHash: c.hash ?? null, message: `${c.path} is new since.` };
  });
}

/**
 * Deletes in one commit, each path only if it is still the version named: by `rev` for all of them (each its version in
 * that commit, a folder's tree with it), or by `baseHash` for one alone. A conflict anywhere deletes nothing, and says
 * what changed, inside the folders too.
 */
async function deleteMany(
  ctx: Context,
  me: Principal,
  workspace: WorkspaceAccess,
  body: z.output<typeof DeleteFilesBody>,
  from: { client: string; agent: string | null },
): Promise<Reply<ChangeSetResult>> {
  const slug = workspace.row.slug;
  const paths = outermost((typeof body.paths === "string" ? [body.paths] : body.paths).map(deletePath));
  if (body.rev !== undefined && body.baseHash !== undefined) {
    throw badRequest("base_and_rev", "Say which version you delete with --rev or with --base, not both.", versionForms(slug, paths));
  }
  if (body.rev === undefined && body.baseHash === undefined) {
    throw badRequest("base_required", `Say which version of ${someOf(paths)} you delete.`, versionForms(slug, paths));
  }
  let ops: ChangeOp[];
  let rev: string | null = null;
  if (body.baseHash !== undefined) {
    if (paths.length > 1) {
      throw badRequest("base_for_one", "--base is the hash of one file or folder; to delete several, name the commit you read them at with --rev.", `fontego ls ${slug} FOLDER --json gives it as rev.`);
    }
    ops = [{ op: "delete", path: paths[0]!, baseHash: body.baseHash }];
  } else {
    // One read before a removal from the history is the commit it became
    rev = (await ctx.removals.translate(ctx, workspace.row, body.rev!))?.rev ?? null;
    if (!rev) {
      throw new ApiError(409, "unknown_rev", `The commit --rev names isn't one "${slug}" has. Nothing was deleted.`, `Read them again: fontego ls ${slug} FOLDER --json gives the latest as rev.`);
    }
    // Each one's version in that commit, in one read: a file's hash, or a folder's (which covers everything in it)
    const kinds = await ctx.repos.kinds(slug, rev, paths);
    const absent = paths.filter((_, i) => !kinds[i] || kinds[i]!.type === "commit");
    if (absent.length) {
      throw new ApiError(
        409,
        "not_in_rev",
        `${someOf(absent)} ${absent.length === 1 ? "isn't" : "aren't"} in ${rev.slice(0, 10)}, the commit --rev names. Nothing was deleted.`,
        `Check the paths, or read them again: fontego ls ${slug} FOLDER --json lists what there is now, with its rev.`,
        { paths: absent },
      );
    }
    ops = paths.map((path, i) => ({ op: "delete", path, baseHash: kinds[i]!.hash }));
  }
  const message = body.message || `Delete ${someOf(paths)}`;
  try {
    const result = await writeChanges(ctx, me, workspace, { baseCommit: null, message, ops }, from);
    return reply(result, statusOf(result));
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "conflict")) throw e;
    const details = e.details as { head: string | null; conflicts: Conflict[] };
    const named = details.conflicts.map((c) => c.path);
    if (!rev) {
      const c = details.conflicts[0]!;
      throw new ApiError(409, "conflict", `${c.message} Nothing was deleted.`, `Read it again (fontego cat ${slug} ${c.path} --json gives its hash, or ls for a folder) and delete that version with --base, or with --rev.`, details);
    }
    // A folder that isn't as it was: what changed in it, named file by file
    const folders = named.filter((p) => ops.some((o) => o.op === "delete" && o.path === p) && details.conflicts.find((c) => c.path === p)?.currentHash === null);
    const inside = folders.length && details.head ? await insideFolders(ctx, slug, rev, details.head, folders) : [];
    const files = details.conflicts.filter((c) => !folders.includes(c.path));
    const said = [
      ...files.map((c) => c.path),
      ...folders.map((f) => {
        const own = inside.filter((c) => c.path.startsWith(`${f}/`));
        return own.length ? `${f}/ (${someOf(own.map((c) => `${c.path} is ${c.reason === "exists" ? "new" : c.reason === "missing" ? "gone" : "changed"}`))})` : `${f}/`;
      }),
    ];
    throw new ApiError(
      409,
      "conflict",
      `Since ${rev.slice(0, 10)}, ${someOf(said)} changed. Nothing was deleted.`,
      `Read them again (fontego ls ${slug} FOLDER -r --json lists what there is now, with its rev) and delete what should still go with that --rev.`,
      { ...details, conflicts: [...files, ...folders.map((f) => details.conflicts.find((c) => c.path === f)!), ...inside] },
    );
  }
}

export const fileWriteOperations = [
  operation({
    method: "PUT",
    path: "/workspaces/{workspace}/files/{+path}",
    summary: "Write one whole file: without baseHash only a new one; with it, an edit of that version (text changed elsewhere meanwhile is merged)",
    access: { workspace: "editor" },
    body: FileWriteBody,
    carriesFiles: true,
    cli: {
      command: {
        name: "write",
        summary: "Write a whole file: a new one, or an edit of the version --base names",
        group: GROUP,
        args: [WORKSPACE, { name: "PATH", to: "path.path", description: "The file, by its path in the workspace: notes/plan.md" }, { name: "CONTENT", to: "body.content", optional: true, stdin: true, description: "The whole new content" }],
        flags: [{ ...BASE, description: "Hash of the version you edit (fontego cat WORKSPACE PATH --json); left out, only a new file is written" }, MESSAGE],
        output: written,
      },
    },
    answers: answer<ChangeSetResult>(),
    handler: ({ ctx, me, workspace, params, body, agent, client }) => {
      const path = asPath(params.path, "write");
      const op: ChangeOp = { op: "put", path, baseHash: body.baseHash ?? null, content: body.content, contentBase64: body.contentBase64, mode: body.mode };
      return writeOne(ctx, me, workspace, op, body.message || `Write ${path}`, { client, agent });
    },
  }),

  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/files",
    summary:
      "Delete files and folders in one commit, each only if it is still the version read: rev, the commit they were read at, for any number; or baseHash for one alone. A folder goes whole",
    access: { workspace: "editor" },
    body: DeleteFilesBody,
    cli: {
      command: {
        name: "rm",
        summary: "Delete files or folders in one commit, if they are still as at the commit --rev names",
        group: GROUP,
        args: [WORKSPACE, { name: "PATH", to: "body.paths", list: true, description: "A file or a folder (with all it holds), by its path in the workspace: notes/plan.md" }],
        flags: [
          {
            name: "rev",
            type: "string",
            to: "body.rev",
            value: "REV",
            description: "The commit you read them at (fontego ls WORKSPACE FOLDER --json gives it as rev; cat and search too): each goes only if it is still as it was there",
          },
          { ...BASE, description: "Instead of --rev, for one alone: its hash (fontego cat WORKSPACE PATH --json, or ls for a folder)" },
          MESSAGE,
        ],
        output: written,
      },
    },
    answers: answer<ChangeSetResult>(),
    handler: ({ ctx, me, workspace, body, agent, client }) => deleteMany(ctx, me, workspace, body, { client, agent }),
  }),

  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/files/{+path}",
    summary: "Delete one file, naming the version you delete (baseHash): if it changed since, nothing is deleted",
    access: { workspace: "editor" },
    body: FileDeleteBody,
    cli: { exempt: "the first way to delete, one file at a time, kept for the clients that use it: fontego rm deletes through DELETE /workspaces/{workspace}/files, one or many" },
    answers: answer<ChangeSetResult>(),
    handler: ({ ctx, me, workspace, params, body, agent, client }) => {
      const path = asPath(params.path, "rm");
      const op: ChangeOp = { op: "delete", path, baseHash: needBase(body.baseHash, workspace.row.slug, path) };
      return writeOne(ctx, me, workspace, op, body.message || `Delete ${path}`, { client, agent });
    },
  }),

  operation({
    method: "POST",
    path: "/workspaces/{workspace}/move",
    summary: "Move or rename one file, naming the version you move (baseHash); the new name must be free",
    access: { workspace: "editor" },
    body: FileMoveBody,
    cli: {
      command: {
        name: "mv",
        summary: "Move or rename a file, if it is still the version --base names",
        group: GROUP,
        args: [WORKSPACE, { name: "FROM", to: "body.from", description: "The file's path now" }, { name: "TO", to: "body.to", description: "Its new path" }],
        flags: [BASE, MESSAGE],
        output: written,
      },
    },
    // A POST, yet it takes the file away from where it was
    mcp: { destructive: true },
    answers: answer<ChangeSetResult>(),
    handler: ({ ctx, me, workspace, body, agent, client }) => {
      const from = asPath(body.from, "mv (from)");
      const to = asPath(body.to, "mv (to)");
      const op: ChangeOp = { op: "move", from, to, baseHash: needBase(body.baseHash, workspace.row.slug, from) };
      return writeOne(ctx, me, workspace, op, body.message || `Move ${from} to ${to}`, { client, agent });
    },
  }),

  operation({
    method: "PATCH",
    path: "/workspaces/{workspace}/files/{+path}",
    summary:
      "Edit a text file by pieces: each old text, there exactly once (or every time, with all), becomes its new text; one edit (old, new) or several in order (edits), on the latest version or, with baseHash, on that one, merged with what changed since",
    access: { workspace: "editor" },
    body: FileEditBody,
    carriesFiles: true,
    cli: {
      command: {
        name: "edit",
        summary: "Change exact pieces of a text file: --old becomes --new (several with --edits)",
        group: GROUP,
        args: [WORKSPACE, { name: "PATH", to: "path.path", description: "The file, by its path in the workspace: notes/plan.md" }],
        flags: [
          { name: "old", type: "string", to: "body.old", value: "TEXT", description: "The exact text to change, as it is now; it must be there once, unless --all" },
          { name: "new", type: "string", to: "body.new", value: "TEXT", description: 'What it becomes ("" deletes it)' },
          { name: "all", type: "boolean", to: "body.all", description: "Change every place the old text is, not just one" },
          {
            name: "edits",
            type: "string",
            to: "body.edits",
            value: "FILE",
            file: { maxBytes: EDITS_MAX_BYTES, json: true },
            description: 'Several edits instead, applied in order: a JSON list of {"old": ..., "new": ..., "all": false}',
          },
          { ...BASE, description: "Hash of the version you read (fontego cat WORKSPACE PATH --json): the edits apply to it, merged with what changed since; left out, the latest" },
          MESSAGE,
        ],
        output: {
          kind: "lines",
          rows: "changes",
          line: "Edited {path}{merged|if: (merged with a change made meanwhile)}{hash|if:. Its hash is now }{hash}",
          empty: "Nothing changed: the new text is the same as the old.",
        },
      },
    },
    answers: answer<FileEditResult>(),
    handler: async ({ ctx, me, workspace, params, body, agent, client }) => {
      const slug = workspace.row.slug;
      const path = asPath(params.path, "edit");
      const edits = editsOf(body);
      const head = await ctx.repos.head(slug);
      const current = head ? await ctx.repos.entry(slug, head, path) : null;
      if (current?.type === "tree") throw badRequest("is_folder", `${path} is a folder.`, `Edit one of its files: fontego ls ${slug} ${path}`);
      // A path this caller may not write says so first, before the old text is looked for: then nothing else matters
      ctx.pathRules.guard(workspace.row, workspace.role, { scoped: scopedAs(me), person: workspace.person })(path, "write", current?.mode === "120000");
      if (current?.mode === "120000") throw notText(path, "is a symbolic link");
      // The version the edits apply to: the one named, or the latest. The write that follows names it as its base, so
      // whatever changed since (another write while this one was being made, too) is merged, or is a conflict.
      let base: string;
      if (body.baseHash !== undefined) {
        if (!(await ctx.repos.hasBlob(slug, body.baseHash))) {
          throw new ApiError(409, "unknown_base", `The version --base names isn't one "${slug}" has. Nothing was written.`, `Read it again (fontego cat ${slug} ${path} --json gives its content and hash) and send that hash.`);
        }
        base = body.baseHash;
      } else {
        if (!current) throw notFound(`${path} doesn't exist in "${slug}".`, `To create it: fontego write ${slug} ${path} < FILE`);
        base = current.hash;
      }
      const text = textContent(await ctx.repos.readBlob(slug, base));
      if (text === null) throw notText(path, base === current?.hash ? "isn't text (UTF-8)" : "wasn't text (UTF-8) in the version --base names");
      let edited: { text: string; replaced: number[] };
      try {
        edited = applyEdits(text, edits, ctx.config.policy.maxFileBytes);
      } catch (e) {
        if (e instanceof EditMismatch) throw mismatch(e, edits, body.edits !== undefined, text, slug, path);
        if (e instanceof EditTooLarge) {
          const max = ctx.config.policy.maxFileBytes;
          throw new ApiError(422, "file_too_large", `${path} would be ${e.bytes} bytes; the limit is ${max}. Nothing was written.`, "Change less at a time, or ask the server admin to raise maxFileBytes.", { path });
        }
        throw e;
      }
      const op: ChangeOp = { op: "put", path, baseHash: base, content: edited.text };
      const result = await commitOne(ctx, me, workspace, op, body.message || `Edit ${path}`, { client, agent }, (c) => editHint(c, slug));
      return reply({ ...result, replaced: edited.replaced }, statusOf(result));
    },
  }),
];
