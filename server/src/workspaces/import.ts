// A new workspace and what fills it: nothing, a template, a folder, a zip or a Git repository (with its history, or
// only its last version). Every file goes through the same checks as any write (checkWrite in files/changes.ts: the
// workspace's rejected paths, size, secrets, where a symlink points) and through the ignore rules the source carries
// (.fontegoignore, built-in junk), as sync would treat new files. Whoever imports becomes the workspace's admin, so
// its protected paths (agent instructions, skills) come in. What is refused is left out and listed; the rest goes in
// as one commit, or, from Git, as its history.
//
// A template is a folder that ships with the server (examples/) or the instance's own (templatesDir in the config).

import { IgnoreRules, TEMPLATE_NAME, type TemplateInfo, type WorkspaceImport } from "@fontego/core";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.ts";
import type { Context } from "../context.ts";
import { ApiError } from "../errors.ts";
import { credentialTrailer, recordCommit, type Writer } from "../files/write.ts";
import { GitError } from "../git.ts";
import type { WriteChange } from "../storage/types.ts";
import { GitSource, redactUrl } from "./git-source.ts";
import type { WorkspaceFields, WorkspaceRow } from "./workspaces.ts";
import { ImportChecker, Skipped, type Candidate } from "./import/checks.ts";
import { folderCandidates, zipCandidates } from "./import/sources.ts";

export type ImportSource =
  | { kind: "empty" }
  | { kind: "template"; name: string }
  | { kind: "folder"; path: string }
  | { kind: "zip"; path: string }
  | { kind: "git"; url: string; branch?: string; history: boolean; pin?: string[] };

/** The templates that ship with the server: the sample workspaces in examples/. */
const BUILT_IN_TEMPLATES = fileURLToPath(new URL("../../../examples", import.meta.url));

/** The templates new workspaces can start from; the instance's own win over built-in ones with the same name. */
export function listTemplates(config: Config): Array<TemplateInfo & { dir: string }> {
  const found = new Map<string, TemplateInfo & { dir: string }>();
  for (const [root, from] of [
    [BUILT_IN_TEMPLATES, "built-in"],
    [config.templatesDir, "instance"],
  ] as const) {
    if (!root || !existsSync(root)) continue;
    for (const name of readdirSync(root).sort()) {
      const dir = join(root, name);
      if (!TEMPLATE_NAME.test(name) || !statSync(dir).isDirectory()) continue;
      found.set(name, { name, description: readmeLine(dir), from, dir });
    }
  }
  return [...found.values()];
}

function readmeLine(dir: string): string {
  try {
    const line = readFileSync(join(dir, "README.md"), "utf8").split("\n").find((l) => l.trim());
    return (line ?? "").replace(/^#+\s*/, "").trim();
  } catch {
    return "";
  }
}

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

function trailers(who: Writer): Record<string, string> {
  return { Client: who.client, ...(who.by ? credentialTrailer(who.by) : {}), ...(who.agent ? { Agent: who.agent } : {}) };
}

/** Writes checked files as the workspace's first commit. */
async function commitFiles(ctx: Context, slug: string, files: Array<{ path: string; bytes: Uint8Array; mode: string }>, message: string, who: Writer) {
  if (!files.length) return null;
  const changes: WriteChange[] = files.map((f) => ({ kind: "put", path: f.path, bytes: f.bytes, mode: f.mode }));
  const commit = await ctx.queue.run(slug, () =>
    ctx.repos.commit(slug, { parent: null, changes, author: { name: who.user.name || who.user.email, email: who.user.email }, message, trailers: trailers(who) }),
  );
  if (commit) recordCommit(ctx, slug, commit, null, files.map((f) => ({ status: "put", path: f.path })), who);
  return commit;
}

/** Fills an empty workspace from a source; the workspace's admin `who` writes it. */
async function fill(ctx: Context, row: WorkspaceRow, source: ImportSource, git: GitSource | null, who: Writer): Promise<WorkspaceImport> {
  const slug = row.slug;
  const guard = ctx.pathRules.guard(row, "admin");
  const policy = ctx.config.policy;
  const skipped = new Skipped();
  const fromDisk = (root: string) => IgnoreRules.load((p) => readFile(join(root, p), "utf8"));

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
    const root = source.kind === "template" ? templateDir(ctx.config, source.name) : source.path;
    const rules = await fromDisk(root);
    const candidates = await folderCandidates(root, rules, skipped);
    const label = source.kind === "template" ? `template ${source.name}` : `folder ${basename(root)}`;
    return importSnapshot(candidates, rules, label, source.kind === "template" ? `Start from the ${label}` : `Import the ${label}`);
  }

  if (source.kind === "zip") {
    const { candidates, read } = zipCandidates(source.path, policy);
    const rules = await IgnoreRules.load(read);
    const label = basename(source.path);
    return importSnapshot(candidates, rules, label, `Import ${label}`);
  }

  // Git: the ignore rules are the ones its last commit carries, for every version.
  const src = git!;
  const tipFiles = await src.files();
  const tipByPath = new Map(tipFiles.map((f) => [f.path, f]));
  const rules = await IgnoreRules.load(async (p) => {
    const f = tipByPath.get(p);
    return f && f.type === "blob" ? new TextDecoder().decode(await src.objects.read(f.hash)) : null;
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
  if (imported.head) recordCommit(ctx, slug, imported.head, null, tree.map((e) => ({ status: "put", path: e.path })), who);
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

function templateDir(config: Config, name: string): string {
  const t = listTemplates(config).find((t) => t.name === name);
  if (!t) {
    const names = listTemplates(config).map((t) => t.name);
    throw new ApiError(404, "no_template", `There is no template "${name}".`, names.length ? `Templates here: ${names.join(", ")}.` : "This server has no templates.");
  }
  return t.dir;
}

/**
 * Creates a workspace, makes `who` its admin and fills it from `source`. The source is read first, so a folder that
 * isn't there or a repository that can't be cloned leaves nothing behind; if the import fails halfway, the new
 * workspace goes too, and running it again starts over.
 */
export async function createWorkspace(
  ctx: Context,
  slug: string,
  fields: WorkspaceFields,
  source: ImportSource,
  who: Writer,
): Promise<{ row: WorkspaceRow; imported: WorkspaceImport }> {
  const taken = ctx.workspaces.get(slug);
  if (taken) {
    throw new ApiError(
      409,
      "exists",
      `Workspace "${slug}" already exists${taken.archived ? ", archived" : ""}.`,
      taken.archived ? `Bring it back with \`fontego admin workspaces unarchive ${slug}\`, or delete it for good first.` : undefined,
    );
  }
  if (source.kind === "template") templateDir(ctx.config, source.name);
  let git: GitSource | null = null;
  if (source.kind === "git") {
    try {
      git = await GitSource.clone(source.url, source.branch, source.pin);
    } catch (e) {
      if (e instanceof GitError) throw new ApiError(422, "clone_failed", `Couldn't clone ${redactUrl(source.url)}: ${e.message}`, "Check the URL and the branch, and that this server can reach it.");
      throw e;
    }
  }
  try {
    await ctx.repos.create(slug);
    const row = ctx.workspaces.create(slug, fields);
    ctx.workspaces.setMember(row.id, who.user.id, "admin");
    try {
      return { row, imported: await fill(ctx, row, source, git, who) };
    } catch (e) {
      ctx.workspaces.remove(row.id);
      await ctx.repos.remove(slug);
      throw e;
    }
  } finally {
    await git?.close();
  }
}

