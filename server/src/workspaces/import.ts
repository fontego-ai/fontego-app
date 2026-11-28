// A new workspace and what fills it: nothing, a template, a folder, a zip or a Git repository (with its history, or
// only its last version). Every file goes through the same checks as any write (checkWrite in files/changes.ts: the
// workspace's rejected paths, size, secrets, where a symlink points) and through the ignore rules the source carries
// (.fontegoignore, built-in junk), as sync would treat new files. Whoever imports becomes the workspace's admin, so
// its protected paths (agent instructions, skills) come in. What is refused is left out and listed; the rest goes in
// as one commit, or, from Git, as its history.
//
// A template is a folder that ships with the server (examples/) or the instance's own (templatesDir in the config),
// and may say what a workspace made from it starts with besides its files: its icon, tags and folder lines
// (templates.ts).

import { IgnoreRules, MAX_RULES_BYTES, rulesOnDisk, type WorkspaceImport } from "@fontego/core";
import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Context } from "../context.ts";
import { ApiError } from "../errors.ts";
import { indexHistory, recordCommit, writerTrailers, type Writer } from "../files/write.ts";
import { workspacesChanged } from "../live/live.ts";
import { GitError } from "../git.ts";
import type { WriteChange } from "../storage/types.ts";
import { checkCategory } from "./categories.ts";
import { GitSource, redactUrl } from "./git-source.ts";
import { checkIcon } from "./icons.ts";
import { findTemplate, type Template } from "./templates.ts";
import type { WorkspaceFields, WorkspaceRow } from "./workspaces.ts";
import { ImportChecker, Skipped, type Candidate } from "./import/checks.ts";
import { folderCandidates, zipCandidates } from "./import/sources.ts";

export type ImportSource =
  | { kind: "empty" }
  | { kind: "template"; name: string }
  | { kind: "folder"; path: string }
  | { kind: "zip"; path: string }
  | {
      kind: "git";
      url: string;
      branch?: string;
      history: boolean;
      /** The addresses the host was checked at (publicHost), for an import through the API */
      pin?: string[];
      /** Asked through the API: git gets nothing of the server's own network setup or home folder (git.ts) */
      outside?: boolean;
    };

/** Reads `--template`, `--from PATH` (a folder or a .zip) and `--git URL`: at most one of them. */
export function sourceFrom(opts: { template?: string; from?: string; git?: string; branch?: string; history?: boolean }): ImportSource {
  const given = [opts.template, opts.from, opts.git].filter((v) => v !== undefined).length;
  if (given > 1) throw new ApiError(400, "invalid_source", "Start from one thing: a template, a folder or zip, or a Git repository.");
  if ((opts.branch !== undefined || opts.history !== undefined) && opts.git === undefined) {
    throw new ApiError(400, "invalid_source", "A branch, or leaving the history out, only goes with a Git repository.");
  }
  if (opts.template !== undefined) return { kind: "template", name: opts.template };
  if (opts.git !== undefined) return { kind: "git", url: opts.git, branch: opts.branch, history: opts.history !== false };
  if (opts.from !== undefined) {
    if (!existsSync(opts.from)) throw new ApiError(404, "not_found", `${opts.from} doesn't exist.`);
    return statSync(opts.from).isDirectory() ? { kind: "folder", path: opts.from } : { kind: "zip", path: opts.from };
  }
  return { kind: "empty" };
}

/** Writes checked files as the workspace's first commit. */
async function commitFiles(ctx: Context, slug: string, files: Array<{ path: string; bytes: Uint8Array; mode: string }>, message: string, who: Writer) {
  if (!files.length) return null;
  const changes: WriteChange[] = files.map((f) => ({ kind: "put", path: f.path, bytes: f.bytes, mode: f.mode }));
  const commit = await ctx.queue.run(slug, () =>
    ctx.repos.commit(slug, { parent: null, changes, author: { name: who.user.name || who.user.email, email: who.user.email }, message, trailers: writerTrailers(who) }),
  );
  if (commit) await recordCommit(ctx, slug, commit, null, files.map((f) => ({ status: "put", path: f.path })), who);
  return commit;
}

/** Whether a zip's or a Git tree's entry is a plain file: a symlink's bytes are where it points, not rules. */
const isPlain = (mode: string) => mode === "100644" || mode === "100755";

/** Fills an empty workspace from a source (a template's folder found already); the workspace's admin `who` writes it. */
async function fill(ctx: Context, row: WorkspaceRow, source: ImportSource, template: Template | null, git: GitSource | null, who: Writer): Promise<WorkspaceImport> {
  const slug = row.slug;
  const guard = ctx.pathRules.guard(row, "admin");
  const policy = ctx.config.policy;
  const skipped = new Skipped();
  // The rules a source carries, read as a synced copy reads them: only from a plain file (on a disk never through a
  // symlink, which could lead to /dev/zero or a pipe), and only their first MiB.
  const fromDisk = (root: string) => IgnoreRules.load(rulesOnDisk(root));

  if (source.kind === "empty") {
    return { kind: "empty", source: "empty", files: 0, commits: 0, head: null, skipped: [], summary: `It is empty. To bring in a folder of yours: fontego link ${slug} FOLDER` };
  }

  async function importSnapshot(candidates: Candidate[], rules: IgnoreRules, label: string, message: string) {
    const checker = new ImportChecker(rules, guard, policy, skipped);
    const files = await checker.checkAll(candidates);
    const head = await commitFiles(ctx, slug, files, message, who);
    return done({
      kind: source.kind,
      source: label,
      files: files.length,
      commits: head ? 1 : 0,
      head,
      ...(source.kind === "git" ? { history: false } : {}),
      skipped: skipped.list(false),
    });
  }

  if (source.kind === "template" || source.kind === "folder") {
    const root = source.kind === "template" ? template!.dir : source.path;
    const rules = await fromDisk(root);
    // A template's .fontego holds what it says of itself (templates.ts): never content, and nothing left out
    const candidates = await folderCandidates(root, rules, skipped, source.kind === "template" ? [".fontego"] : []);
    const label = source.kind === "template" ? `template ${source.name}` : `folder ${basename(root)}`;
    return importSnapshot(candidates, rules, label, source.kind === "template" ? `Start from the ${label}` : `Import the ${label}`);
  }

  if (source.kind === "zip") {
    const { candidates } = zipCandidates(source.path, policy);
    const byPath = new Map(candidates.map((c) => [c.path, c]));
    const rules = await IgnoreRules.load(async (p) => {
      const c = byPath.get(p);
      return c && isPlain(c.mode) ? new TextDecoder().decode(await c.read()) : null;
    });
    const label = basename(source.path);
    return importSnapshot(candidates, rules, label, `Import ${label}`);
  }

  // Git: the ignore rules are the ones its last commit carries, for every version.
  const src = git!;
  const tipFiles = await src.files();
  const tipByPath = new Map(tipFiles.map((f) => [f.path, f]));
  const rules = await IgnoreRules.load(async (p) => {
    const f = tipByPath.get(p);
    // Only its first MiB counts, so no more is read: a rules file of 300 MB took an import to 1.3 GB (2026-11-28)
    return f && f.type === "blob" && isPlain(f.mode) ? new TextDecoder().decode(await src.readStart(f.hash, MAX_RULES_BYTES)) : null;
  });
  const label = `${redactUrl(source.url)} (${src.branch})`;

  if (!source.history) {
    const candidates = tipFiles.map((f) => ({ path: f.path, mode: f.mode, size: f.size, read: () => src.objects.read(f.hash) }));
    return importSnapshot(candidates, rules, label, `Import ${label} at ${src.tip?.slice(0, 12) ?? "its start"}`);
  }

  const checker = new ImportChecker(rules, guard, policy, skipped);
  const decided = new Map<string, boolean>();
  const imported = await ctx.queue.run(slug, () =>
    ctx.repos.importHistory(slug, { gitDir: src.dir, ref: src.ref }, async ({ path, mode, hash }) => {
      const key = `${mode} ${hash} ${path}`;
      const known = decided.get(key);
      if (known !== undefined) return known;
      const info = mode === "160000" ? { size: 0 } : await src.objects.info(hash);
      const ok = (await checker.check({ path, mode, size: info?.size ?? 0, read: () => src.objects.read(hash) })) !== null;
      decided.set(key, ok);
      return ok;
    }),
  );
  const tree = imported.head ? await ctx.repos.tree(slug, imported.head, "", true) : [];
  if (imported.head) await recordCommit(ctx, slug, imported.head, null, tree.map((e) => ({ status: "put", path: e.path })), who);
  return done({
    kind: "git",
    source: label,
    files: tree.length,
    commits: imported.commits,
    head: imported.head,
    history: true,
    rewritten: imported.rewritten,
    skipped: skipped.list(true),
  });
}

/** The sentence that tells people what came in. */
function done(r: Omit<WorkspaceImport, "summary">): WorkspaceImport {
  const from = r.kind === "template" ? `the ${r.source}` : r.kind === "folder" ? `the ${r.source}` : r.source;
  const history = r.history ? `, with its history (${r.commits} commit${r.commits === 1 ? "" : "s"}${r.rewritten ? ", rewritten to leave files out" : ""})` : "";
  const left = r.skipped.length ? `; ${r.skipped.length} left out` : "";
  return { ...r, summary: `${r.files} file${r.files === 1 ? "" : "s"} from ${from}${history}${left}.` };
}

/** What a new workspace is given: its icon as asked for (checked here), the rest as WorkspaceFields. */
export type NewWorkspaceFields = Omit<WorkspaceFields, "icon"> & { icon?: string | null };

/** Why an id can't be had: a workspace has it, or another creation is making it right now. */
function taken(ctx: Context, slug: string): never {
  const row = ctx.workspaces.find(slug);
  if (row?.creating) {
    throw new ApiError(409, "creating", `Workspace "${slug}" is being created right now.`, "Wait for that creation to finish, or choose another id.");
  }
  throw new ApiError(
    409,
    "exists",
    `Workspace "${slug}" already exists${row?.archived ? ", archived" : ""}.`,
    row?.archived ? `Bring it back with \`fontego admin workspaces unarchive ${slug}\`, or delete it for good first.` : undefined,
  );
}

/**
 * Creates a workspace, makes `who` its admin and fills it from `source`: the one way to create one, for the API and
 * for fontego-server. The source is read first, so a folder that isn't there or a repository that can't be cloned
 * leaves nothing behind. Then the id is reserved, before its repository is made, so of two creations of one id only
 * one goes on (the other gets 409), and nobody sees the workspace until it is published, full. If the import fails
 * halfway, nothing of it stays. If the process dies halfway, its reservation stays, as an interrupted creation: running
 * this again takes it over and starts afresh, and a server admin can delete it.
 */
export async function createWorkspace(
  ctx: Context,
  slug: string,
  given: NewWorkspaceFields,
  source: ImportSource,
  who: Writer,
): Promise<{ row: WorkspaceRow; imported: WorkspaceImport }> {
  const before = ctx.workspaces.find(slug);
  if (before && !(before.creating && !ctx.workspaces.running(before))) taken(ctx, slug);
  // A template brings an icon, tags and folder lines; what is given wins, also to say none.
  const template = source.kind === "template" ? findTemplate(ctx.config, source.name) : null;
  const fields: WorkspaceFields = {
    name: given.name,
    description: given.description,
    category: given.category === undefined ? undefined : checkCategory(ctx.settings, given.category),
    icon: given.icon !== undefined ? checkIcon(given.icon) : (template?.icon ?? null),
    tags: given.tags ?? template?.tags ?? [],
  };
  let git: GitSource | null = null;
  if (source.kind === "git") {
    try {
      git = await GitSource.clone(source.url, source.branch, source.pin, source.outside);
    } catch (e) {
      if (e instanceof GitError) throw new ApiError(422, "clone_failed", `Couldn't clone ${redactUrl(source.url)}: ${e.message}`, "Check the URL and the branch, and that this server can reach it.");
      throw e;
    }
  }
  try {
    const reserved = ctx.workspaces.reserve(slug, fields) ?? taken(ctx, slug);
    const row = reserved.row;
    let made = false;
    try {
      // Under a reservation, a repository there is what an interrupted creation of this id left. Without one, it came
      // from elsewhere (a backup?), and it isn't this creation's to throw away.
      if (!reserved.interrupted && (await ctx.repos.exists(slug)) && (await ctx.repos.head(slug))) {
        throw new ApiError(
          409,
          "repository_exists",
          `There is already a repository with history for "${slug}" on this server, but no workspace.`,
          "It may come from a backup restored without its database. Choose another id, or ask whoever runs the server.",
        );
      }
      made = true;
      await ctx.repos.remove(slug);
      if (reserved.interrupted) {
        ctx.audit.forgetCreation(slug, reserved.interrupted.created_at);
        ctx.history.forget(row.id, slug);
      }
      await ctx.repos.create(slug);
      ctx.workspaces.setMember(row.id, who.user.id, "admin");
      const imported = await fill(ctx, row, source, template, git, who);
      // The template's folder lines, for the folders that came in: a line for one left out would be an orphan already
      if (template?.lines.length) await ctx.folders.seed(row, template.lines, who.user.id);
      ctx.workspaces.publish(row);
      // Its history is in the activity already when it brought one; an empty one is noted as read too
      await indexHistory(ctx, slug);
      workspacesChanged(ctx, slug);
      return { row: ctx.workspaces.get(slug)!, imported };
    } catch (e) {
      // Nothing of it stays; if its repository can't go, it stays an interrupted creation, for the next attempt.
      if (!made || !ctx.workspaces.holds(row)) ctx.workspaces.release(row);
      else {
        try {
          await ctx.repos.remove(slug);
          ctx.audit.forgetCreation(slug, row.created_at);
          ctx.workspaces.release(row);
        } catch {
          ctx.workspaces.abandon(row);
        }
      }
      throw e;
    }
  } finally {
    await git?.close();
  }
}
