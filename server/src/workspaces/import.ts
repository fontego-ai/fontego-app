// A new workspace and what fills it: nothing, a template, a folder, a zip or a Git repository (with its history, or
// only its last version). Every file goes through the same checks as any write (checkWrite in files/changes.ts: the
// workspace's rejected paths, size, secrets, where a symlink points) and through the ignore rules the source carries
// (.fontegoignore, built-in junk), as sync would treat new files. Whoever imports becomes the workspace's admin, so
// its protected paths (agent instructions, skills) come in. What is refused is left out and listed; the rest goes in
// as one commit, or, from Git, as its history.
//
// A template is a folder that ships with the server (examples/) or the instance's own (templatesDir in the config).

import {
  IgnoreRules,
  normalizePath,
  PathError,
  TEMPLATE_NAME,
  type IgnoreMatch,
  type SkippedFile,
  type TemplateInfo,
  type WorkspaceImport,
} from "@fontego/core";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.ts";
import type { Context } from "../context.ts";
import { ApiError } from "../errors.ts";
import { checkWrite } from "../files/changes.ts";
import { credentialTrailer, recordCommit, type Writer } from "../files/write.ts";
import { GitError } from "../git.ts";
import type { Policy } from "../policy.ts";
import type { WriteChange } from "../storage/types.ts";
import { GitSource, redactUrl } from "./git-source.ts";
import type { PathGuard } from "./paths.ts";
import type { WorkspaceFields, WorkspaceRow } from "./workspaces.ts";
import { readZip, ZipEntryError, ZipError } from "./zip.ts";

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

/** Files an import left out, one entry per path. */
class Skipped {
  private readonly byPath = new Map<string, SkippedFile>();

  add(path: string, code: string, message: string, hint?: string) {
    const known = this.byPath.get(path);
    if (known) known.versions = (known.versions ?? 1) + 1;
    else this.byPath.set(path, { path, code, message, ...(hint ? { hint } : {}) });
  }

  list(history: boolean): SkippedFile[] {
    return [...this.byPath.values()].map((s) => (history ? { ...s, versions: s.versions ?? 1 } : (({ versions: _, ...rest }) => rest)(s)));
  }
}

const ignoredBy = (m: IgnoreMatch) => (m.source === "built-in" ? `the built-in rule ${m.pattern}` : `${m.pattern} in ${m.source}${m.line ? ` (line ${m.line})` : ""}`);

/** One file a source offers, read only when its turn comes. */
interface Candidate {
  path: string;
  mode: string;
  size: number;
  read: () => Promise<Uint8Array>;
}

/** The checks one file goes through; its bytes if it comes in, or null with the reason noted. */
class Checker {
  constructor(
    private readonly rules: IgnoreRules,
    private readonly guard: PathGuard,
    private readonly policy: Policy,
    readonly skipped: Skipped,
  ) {}

  async check(c: Candidate): Promise<{ path: string; bytes: Uint8Array } | null> {
    let path: string;
    try {
      path = normalizePath(c.path);
    } catch (e) {
      if (e instanceof PathError) return this.skip(c.path, e.code, e.message, e.hint);
      throw e;
    }
    await this.rules.prepare(path);
    const m = this.rules.match(path, false);
    if (m.ignored) return this.skip(m.folder ? `${m.folder}/` : path, "ignored", `Ignored by ${ignoredBy(m)}.`);
    if (c.mode === "160000") return this.skip(path, "submodule", `${path} is a Git submodule; its files are in another repository.`, "Import that repository on its own.");
    if (c.size > this.policy.maxFileBytes) {
      return this.skip(path, "file_too_large", `${path} is ${c.size} bytes; the limit is ${this.policy.maxFileBytes}.`, "Keep large binaries out of the workspace, or ask the server admin to raise maxFileBytes.");
    }
    let bytes: Uint8Array;
    try {
      bytes = await c.read();
    } catch (e) {
      if (e instanceof ZipEntryError) return this.skip(path, e.code, e.message);
      throw e;
    }
    try {
      checkWrite(path, bytes, c.mode, this.policy, this.guard);
    } catch (e) {
      if (e instanceof ApiError) return this.skip(path, e.code, e.message, e.hint);
      throw e;
    }
    return { path, bytes };
  }

  private skip(path: string, code: string, message: string, hint?: string): null {
    this.skipped.add(path, code, message, hint);
    return null;
  }
}

/** A folder on this machine, walked without following symlinks and without going into folders the rules ignore. */
async function folderCandidates(root: string, rules: IgnoreRules, skipped: Skipped): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const walk = async (dir: string) => {
    const entries = (await readdir(join(root, dir), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      const abs = join(root, rel);
      if (e.isDirectory()) {
        const m = rules.match(rel, true);
        if (m.ignored) {
          skipped.add(`${rel}/`, "ignored", `Ignored by ${ignoredBy(m)}.`);
          continue;
        }
        await rules.enter(rel);
        await walk(rel);
      } else if (e.isSymbolicLink()) {
        out.push({ path: rel, mode: "120000", size: 0, read: async () => new TextEncoder().encode(await readlink(abs)) });
      } else if (e.isFile()) {
        const st = await lstat(abs);
        out.push({ path: rel, mode: st.mode & 0o111 ? "100755" : "100644", size: st.size, read: async () => new Uint8Array(await readFile(abs)) });
      } else {
        skipped.add(rel, "not_a_file", `${rel} is not a file, a folder or a symlink.`);
      }
    }
  };
  await walk("");
  return out;
}

/** Zips made on macOS carry this folder of resource forks: never content. */
const MAC_ZIP_JUNK = /^__MACOSX(\/|$)/;

function zipCandidates(path: string, policy: Policy, skipped: Skipped): { candidates: Candidate[]; read: (p: string) => Promise<string | null> } {
  let entries;
  try {
    entries = readZip(new Uint8Array(readFileSync(path)));
  } catch (e) {
    if (e instanceof ZipError) throw new ApiError(422, "invalid_zip", `${basename(path)}: ${e.message}`);
    throw e;
  }
  entries = entries.filter((e) => !MAC_ZIP_JUNK.test(e.path));
  // A zip of a folder usually holds that folder: its files come in at the top.
  const top = entries[0]?.path.split("/")[0];
  const strip = top && entries.every((e) => e.path.startsWith(`${top}/`)) ? top.length + 1 : 0;
  const candidates = entries.map((e) => ({ path: e.path.slice(strip), mode: e.mode, size: e.size, read: async () => e.read(policy.maxFileBytes) }));
  const byPath = new Map(candidates.map((c) => [c.path, c]));
  return {
    candidates,
    read: async (p) => {
      const c = byPath.get(p);
      return c ? new TextDecoder().decode(await c.read()) : null;
    },
  };
}

/** A file and a folder with the same name can't both be in a workspace; the file stays out. */
function dropClashes(files: Array<{ path: string; bytes: Uint8Array; mode: string }>, skipped: Skipped) {
  const folders = new Set<string>();
  for (const f of files) {
    const parts = f.path.split("/");
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/"));
  }
  return files.filter((f) => {
    if (!folders.has(f.path)) return true;
    skipped.add(f.path, "exists", `${f.path} is both a file and a folder in the source; the folder came in.`);
    return false;
  });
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

async function checkAll(candidates: Candidate[], checker: Checker) {
  const files: Array<{ path: string; bytes: Uint8Array; mode: string }> = [];
  for (const c of candidates) {
    const ok = await checker.check(c);
    if (ok) files.push({ ...ok, mode: c.mode });
  }
  return dropClashes(files, checker.skipped);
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

  if (source.kind === "template" || source.kind === "folder") {
    const root = source.kind === "template" ? templateDir(ctx.config, source.name) : source.path;
    const rules = await fromDisk(root);
    const files = await checkAll(await folderCandidates(root, rules, skipped), new Checker(rules, guard, policy, skipped));
    const label = source.kind === "template" ? `template ${source.name}` : `folder ${basename(root)}`;
    const head = await commitFiles(ctx, slug, files, source.kind === "template" ? `Start from the ${label}` : `Import the ${label}`, who);
    return done({ kind: source.kind, source: label, files: files.length, commits: head ? 1 : 0, head, skipped: skipped.list(false) });
  }

  if (source.kind === "zip") {
    const { candidates, read } = zipCandidates(source.path, policy, skipped);
    const rules = await IgnoreRules.load(read);
    const files = await checkAll(candidates, new Checker(rules, guard, policy, skipped));
    const label = basename(source.path);
    const head = await commitFiles(ctx, slug, files, `Import ${label}`, who);
    return done({ kind: "zip", source: label, files: files.length, commits: head ? 1 : 0, head, skipped: skipped.list(false) });
  }

  // Git: the ignore rules are the ones its last commit carries, for every version.
  const src = git!;
  const tipFiles = await src.files();
  const tipByPath = new Map(tipFiles.map((f) => [f.path, f]));
  const rules = await IgnoreRules.load(async (p) => {
    const f = tipByPath.get(p);
    return f && f.type === "blob" ? new TextDecoder().decode(await src.objects.read(f.hash)) : null;
  });
  const checker = new Checker(rules, guard, policy, skipped);
  const label = `${redactUrl(source.url)} (${src.branch})`;

  if (!source.history) {
    const candidates = tipFiles.map((f) => ({ path: f.path, mode: f.mode, size: f.size, read: () => src.objects.read(f.hash) }));
    const files = await checkAll(candidates, checker);
    const head = await commitFiles(ctx, slug, files, `Import ${label} at ${src.tip?.slice(0, 12) ?? "its start"}`, who);
    return done({ kind: "git", source: label, files: files.length, commits: head ? 1 : 0, head, history: false, skipped: skipped.list(false) });
  }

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

