// Storage adapter "disk": one bare Git repository per workspace under <dataDir>/repos/<slug>.git.

import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Commit, CommitFile, SearchFile, SearchHit, SyncChange, TreeEntry } from "@fontego/core";
import { git, GitError, gitStream, gitText, splitNul, stripSignedCommits, ZERO_OID } from "../git.ts";
import {
  StaleHeadError,
  type CommitInput,
  type Entry,
  type HistorySource,
  type ImportedHistory,
  type KeepFile,
  type LogOptions,
  type RepoStore,
  type WalkOptions,
} from "./types.ts";

const MAIN = "refs/heads/main";
const COMMITTER = { name: "fontego-server", email: "server@fontego.invalid" };

function parseLsTree(text: string): Entry[] {
  // "<mode> <type> <hash> <size>\t<path>" per NUL-terminated record (-l gives the size, "-" for trees)
  return splitNul(text).map((rec) => {
    const tab = rec.indexOf("\t");
    const [mode = "", type = "", hash = "", size = "-"] = rec.slice(0, tab).split(/ +/);
    return {
      path: rec.slice(tab + 1),
      type: type === "tree" ? "tree" : "blob",
      mode,
      hash,
      size: size === "-" ? null : Number(size),
    } satisfies Entry;
  });
}

function parseTrailers(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split("\x1f")) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/** A path as fast-export writes it: as is, or in double quotes with C escapes (octal for every non-ASCII byte). */
function unquotePath(token: string): string {
  if (!token.startsWith('"')) return token;
  const bytes: number[] = [];
  const simple: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  for (let i = 1; i < token.length - 1; i++) {
    const c = token[i]!;
    if (c !== "\\") {
      bytes.push(c.charCodeAt(0));
      continue;
    }
    const next = token[i + 1]!;
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(token.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
}

/**
 * Goes through a `fast-export --no-data` stream and asks about each file version a commit brings (its "M" lines); one
 * left out becomes a "D", so that commit and the ones after it don't have it until a later version is kept.
 * Commit messages ("data N" blocks) pass through untouched.
 */
async function filterExport(input: Uint8Array, keep: KeepFile): Promise<{ out: Uint8Array; dropped: number; commits: number }> {
  const parts: Uint8Array[] = [];
  const text = new TextDecoder();
  const enc = new TextEncoder();
  let dropped = 0;
  let commits = 0;
  let i = 0;
  while (i < input.length) {
    const nl = input.indexOf(10, i);
    const end = nl < 0 ? input.length : nl;
    const line = text.decode(input.subarray(i, end));
    if (line.startsWith("data ")) {
      const stop = end + 1 + Number(line.slice(5));
      parts.push(input.subarray(i, stop));
      i = stop;
      continue;
    }
    if (line.startsWith("commit ")) commits++;
    if (line.startsWith("M ")) {
      // "M <mode> <hash> <path>"
      const [, mode = "", hash = ""] = line.split(" ", 3);
      const pathToken = line.slice(4 + mode.length + hash.length);
      let path: string | null;
      try {
        path = unquotePath(pathToken);
      } catch {
        path = null; // not UTF-8: no workspace path can hold it
      }
      if (path === null || !(await keep({ path, mode, hash }))) {
        parts.push(enc.encode(`D ${pathToken}\n`));
        dropped++;
        i = end + 1;
        continue;
      }
    }
    parts.push(input.subarray(i, Math.min(end + 1, input.length)));
    i = end + 1;
  }
  return { out: Buffer.concat(parts), dropped, commits };
}

/**
 * One commit per record. Every field ends in NUL, which a commit message can't hold, so the fields are read by
 * position and nothing in a message can be mistaken for the next field. With -z, Git ends the format with one more
 * NUL, then the files (with --raw: ":<old mode> <new mode> <old hash> <new hash> <status>", NUL, the path, NUL).
 */
const LOG_FORMAT = "%x1e%H%x00%P%x00%an%x00%ae%x00%aI%x00%B%x00%(trailers:only,unfold,separator=%x1f)%x00";
const LOG_FIELDS = 7;

/** What `git log` needs to give each commit's files: against the first parent, renames as delete and add. */
const filesArgs = (files: number | undefined) => (files ? ["--raw", "--no-abbrev", "--no-renames", "--diff-merges=first-parent", "--root"] : []);

/** A revision for git's command line: never something it could read as an option. */
function revArg(rev: string): string {
  if (!/^[A-Za-z0-9/_.^~-]+$/.test(rev) || rev.startsWith("-")) throw new Error(`"${rev}" is not a revision.`);
  return rev;
}

const FILE_STATUS: Record<string, CommitFile["status"]> = { A: "added", D: "deleted" };

/** Reads the output of `git log` with LOG_FORMAT a piece at a time, and gives each commit as soon as it is whole. */
async function* parseLog(chunks: AsyncIterable<Uint8Array>, maxFiles: number | undefined): AsyncGenerator<Commit> {
  const utf8 = new TextDecoder();
  let pending: Uint8Array = new Uint8Array(0);
  let fields: string[] | null = null;
  let current: Commit | null = null;
  let meta: string | null = null;
  const cap = maxFiles ?? 0;

  function* take(token: string): Generator<Commit> {
    if (fields !== null) {
      fields.push(token);
      if (fields.length < LOG_FIELDS) return;
      const [head = "", parents = "", name = "", email = "", date = "", message = "", trailers = ""] = fields;
      fields = null;
      current = {
        commit: head,
        parents: parents ? parents.split(" ") : [],
        author: { name, email },
        date,
        message: message.trim(),
        trailers: parseTrailers(trailers.trim()),
        ...(maxFiles ? { files: [], filesTotal: 0 } : {}),
      };
      return;
    }
    if (meta !== null) {
      // ":<old mode> <new mode> <old hash> <new hash> <status>" then this, the path
      const [, newMode = "", , , status = ""] = meta.split(" ");
      meta = null;
      if (current?.files) {
        current.filesTotal = (current.filesTotal ?? 0) + 1;
        if (current.files.length < cap) {
          const s = FILE_STATUS[status[0] ?? ""] ?? "modified";
          current.files.push(s === "deleted" ? { status: s, path: token } : { status: s, path: token, mode: newMode });
        }
      }
      return;
    }
    const t = token.replace(/^\n+/, "");
    if (t.startsWith("\x1e")) {
      if (current) yield current;
      current = null;
      fields = [t.slice(1)];
    } else if (t.startsWith(":")) meta = t.slice(1);
  }

  for await (const chunk of chunks) {
    const buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let start = 0;
    for (let nul = buf.indexOf(0, start); nul >= 0; nul = buf.indexOf(0, start)) {
      yield* take(utf8.decode(buf.subarray(start, nul)));
      start = nul + 1;
    }
    pending = buf.slice(start);
  }
  if (pending.length) yield* take(utf8.decode(pending));
  if (current) yield current;
}

/** A search hit keeps this much of its line at most, the most an answer's text holds, and how much shows each side of the match */
export const SEARCH_LINE_BYTES = 16 * 1024;
export const SEARCH_BYTES = 1024 * 1024;
export const SEARCH_CONTEXT = 200;

/** A line as a hit shows it: the match with up to SEARCH_CONTEXT characters each side, … where it was cut. */
export function around(text: string, query: string): string {
  if (text.length <= 2 * SEARCH_CONTEXT + query.length) return text;
  const at = Math.max(0, text.toLowerCase().indexOf(query.toLowerCase()));
  const start = Math.max(0, at - SEARCH_CONTEXT);
  const end = Math.min(text.length, at + query.length + SEARCH_CONTEXT);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

export class GitDiskStore implements RepoStore {
  readonly kind = "disk";

  constructor(private readonly root: string) {}

  private dir(ws: string): string {
    return join(this.root, `${ws}.git`);
  }

  async create(ws: string): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await git(["init", "--bare", "--quiet", "--initial-branch=main", this.dir(ws)]);
    // Never run hooks or let gc race with writers in odd ways; keep reflogs for recovery.
    await git(["config", "core.logAllRefUpdates", "always"], { gitDir: this.dir(ws) });
  }

  async remove(ws: string): Promise<void> {
    await rm(this.dir(ws), { recursive: true, force: true });
  }

  async exists(ws: string): Promise<boolean> {
    try {
      return (await stat(join(this.dir(ws), "HEAD"))).isFile();
    } catch {
      return false;
    }
  }

  async head(ws: string): Promise<string | null> {
    return this.resolve(ws, MAIN);
  }

  async resolve(ws: string, rev: string): Promise<string | null> {
    if (!/^[A-Za-z0-9/_.-]+$/.test(rev) || rev.startsWith("-")) return null;
    const r = await git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { gitDir: this.dir(ws), ok: [0, 1, 128] });
    if (r.code !== 0) return null;
    return new TextDecoder().decode(r.stdout).trim() || null;
  }

  async isAncestor(ws: string, ancestor: string, descendant: string): Promise<boolean> {
    const r = await git(["merge-base", "--is-ancestor", ancestor, descendant], { gitDir: this.dir(ws), ok: [0, 1, 128] });
    return r.code === 0;
  }

  async entry(ws: string, rev: string, path: string): Promise<Entry | null> {
    const out = await gitText(["ls-tree", "-z", "-l", rev, "--", path], { gitDir: this.dir(ws) });
    return parseLsTree(out).find((e) => e.path === path) ?? null;
  }

  async kinds(ws: string, rev: string, paths: string[]): Promise<Array<{ type: string; hash: string } | null>> {
    if (!paths.length) return [];
    if (!/^[0-9a-f]{40}$/.test(rev)) throw new Error(`kinds needs a commit id, not ${rev}`);
    // One line per path (a workspace's paths hold no line break), one answer per line: "<type> <hash>" or "<what> missing"
    const out = await gitText(["cat-file", "--batch-check=%(objecttype) %(objectname)"], { gitDir: this.dir(ws), input: paths.map((p) => `${rev}:${p}\n`).join("") });
    const lines = out.split("\n");
    return paths.map((_, i) => {
      const [type = "", hash = ""] = (lines[i] ?? "").split(" ");
      return /^(blob|tree|commit)$/.test(type) && /^[0-9a-f]{40}$/.test(hash) ? { type, hash } : null;
    });
  }

  async tree(ws: string, rev: string, prefix: string, recursive: boolean): Promise<TreeEntry[]> {
    const args = ["ls-tree", "-z", "-l"];
    if (recursive) args.push("-r");
    args.push(rev);
    if (prefix) args.push("--", recursive ? prefix : `${prefix}/`);
    const out = await gitText(args, { gitDir: this.dir(ws) });
    return parseLsTree(out);
  }

  async hasBlob(ws: string, hash: string): Promise<boolean> {
    if (!/^[0-9a-f]{40}$/.test(hash)) return false;
    const r = await git(["cat-file", "-t", hash], { gitDir: this.dir(ws), ok: [0, 1, 128] });
    return r.code === 0 && new TextDecoder().decode(r.stdout).trim() === "blob";
  }

  async readBlob(ws: string, hash: string): Promise<Uint8Array> {
    return (await git(["cat-file", "blob", hash], { gitDir: this.dir(ws) })).stdout;
  }

  async log(ws: string, opts: LogOptions): Promise<Commit[]> {
    const args = ["log", "-z", `--format=${LOG_FORMAT}`, `-n${Math.max(1, Math.floor(opts.limit))}`, ...filesArgs(opts.files)];
    if (opts.skip) args.push(`--skip=${Math.max(0, Math.floor(opts.skip))}`);
    if (opts.path && opts.files) args.push("--full-diff");
    args.push(revArg(opts.rev));
    if (opts.path) args.push("--", opts.path);
    const out: Commit[] = [];
    for await (const c of parseLog(gitStream(args, { gitDir: this.dir(ws) }), opts.files)) out.push(c);
    return out;
  }

  walk(ws: string, opts: WalkOptions): AsyncIterable<Commit> {
    const args = ["log", "-z", `--format=${LOG_FORMAT}`, ...filesArgs(opts.files)];
    if (opts.firstParent) args.push("--first-parent");
    if (opts.reverse) args.push("--reverse");
    args.push(revArg(opts.rev));
    if (opts.not) args.push(`^${revArg(opts.not)}`);
    return parseLog(gitStream(args, { gitDir: this.dir(ws) }), opts.files);
  }

  async diff(ws: string, from: string | null, to: string): Promise<SyncChange[]> {
    if (!from) {
      return (await this.tree(ws, to, "", true)).map((e) => ({ status: "put", path: e.path, hash: e.hash, mode: e.mode }));
    }
    const out = await gitText(["diff-tree", "-r", "-z", "--raw", "--no-renames", from, to], { gitDir: this.dir(ws) });
    const parts = splitNul(out);
    const changes: SyncChange[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      // ":<oldmode> <newmode> <oldsha> <newsha> <status>" then the path
      const [, newMode = "", , newSha = "", status = ""] = (parts[i] ?? "").slice(1).split(" ");
      const path = parts[i + 1] ?? "";
      if (status.startsWith("D")) changes.push({ status: "delete", path });
      else changes.push({ status: "put", path, hash: newSha, mode: newMode });
    }
    return changes;
  }

  /**
   * Lines that hold the text, at most `limit`, and whether there are more. Git's output is read as it comes and git
   * stopped once there are enough: a hit keeps the first SEARCH_LINE_BYTES of its line, shown around the match
   * (SEARCH_CONTEXT characters each side), and an answer at most SEARCH_BYTES of text. Before (2026-11-28) each hit was
   * its whole line: three one-line files of 19.5 MB made one search a 58.5 MB answer, and five at once took the server
   * to 1.75 GB. Git gives each file one line more than the limit, so one file that alone has more says so too.
   */
  async grep(ws: string, rev: string, query: string, prefix: string, limit: number): Promise<{ hits: SearchHit[]; complete: boolean }> {
    const args = ["grep", "-z", "-n", "-I", "-F", "-i", `--max-count=${limit + 1}`, "-e", query, rev];
    if (prefix) args.push("--", prefix);
    const hits: SearchHit[] = [];
    const lead = `${rev}:`;
    const decoder = new TextDecoder();
    let budget = SEARCH_BYTES;
    // The record being read ("<rev>:<path>\0<line>\0<text>\n"), no more than its first SEARCH_LINE_BYTES
    let kept: Uint8Array[] = [];
    let size = 0;
    const take = (bytes: Uint8Array) => {
      const room = SEARCH_LINE_BYTES - size;
      if (room <= 0) return;
      const part = bytes.length > room ? bytes.subarray(0, room) : bytes;
      kept.push(part);
      size += part.length;
    };
    const finish = () => {
      const record = decoder.decode(Buffer.concat(kept));
      kept = [];
      size = 0;
      const [where = "", num = "0", ...rest] = record.split("\0");
      const text = around(rest.join("\0"), query);
      hits.push({ path: where.startsWith(lead) ? where.slice(lead.length) : where, line: Number(num), text });
      budget -= text.length + where.length;
    };
    // Full: as many hits as asked, or as much text as an answer carries. Anything git says after that is one more.
    const full = () => hits.length >= limit || budget <= 0;
    for await (const chunk of gitStream(args, { gitDir: this.dir(ws), ok: [0, 1] })) {
      let from = 0;
      for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
        if (full()) return { hits, complete: false };
        take(chunk.subarray(from, at));
        finish();
        from = at + 1;
      }
      if (from < chunk.length) {
        if (full()) return { hits, complete: false };
        take(chunk.subarray(from));
      }
    }
    if (size) {
      if (full()) return { hits, complete: false };
      finish();
    }
    return { hits, complete: true };
  }

  /**
   * The files that hold the text, and how many of their lines do: at most `limit` of them, in the order of their paths,
   * and the totals of all, past the limit too. Git counts them (`--count`), one short line per file, so the whole
   * answer is read whatever its number, and only `limit` files are kept.
   */
  async grepFiles(ws: string, rev: string, query: string, prefix: string, limit: number): Promise<{ files: SearchFile[]; total: { files: number; lines: number } }> {
    const args = ["grep", "-z", "-c", "-I", "-F", "-i", "-e", query, rev];
    if (prefix) args.push("--", prefix);
    const files: SearchFile[] = [];
    const total = { files: 0, lines: 0 };
    const lead = `${rev}:`;
    const decoder = new TextDecoder();
    // One record per file: "<rev>:<path>\0<lines>\n" (a workspace's paths hold no NUL nor line break)
    const record = (bytes: Uint8Array) => {
      const text = decoder.decode(bytes);
      const nul = text.lastIndexOf("\0");
      const lines = Number(text.slice(nul + 1));
      if (nul < 0 || !Number.isInteger(lines)) return;
      total.files++;
      total.lines += lines;
      const where = text.slice(0, nul);
      if (files.length < limit) files.push({ path: where.startsWith(lead) ? where.slice(lead.length) : where, lines });
    };
    let parts: Uint8Array[] = [];
    for await (const chunk of gitStream(args, { gitDir: this.dir(ws), ok: [0, 1] })) {
      let from = 0;
      for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
        parts.push(chunk.subarray(from, at));
        record(Buffer.concat(parts));
        parts = [];
        from = at + 1;
      }
      if (from < chunk.length) parts.push(chunk.subarray(from));
    }
    if (parts.length) record(Buffer.concat(parts));
    return { files, total };
  }

  async importHistory(ws: string, source: HistorySource, keep: KeepFile): Promise<ImportedHistory> {
    const gitDir = this.dir(ws);
    if (await this.head(ws)) throw new Error(`${ws} already has commits; history only goes into an empty workspace.`);
    const exported = await git(
      ["fast-export", "--no-data", "--reencode=yes", "--signed-tags=strip", ...(await stripSignedCommits()), "--use-done-feature", `--refspec=${source.ref}:${MAIN}`, source.ref],
      { gitDir: source.gitDir },
    );
    const { out, dropped, commits } = await filterExport(exported.stdout, keep);
    if (commits === 0) return { head: null, commits: 0, rewritten: false };
    if (dropped === 0) {
      // Nothing to leave out: the commits come in as they are, signatures and ids included.
      await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", source.gitDir, `+${source.ref}:${MAIN}`], { gitDir });
    } else {
      // The rewritten commits point to files by their hash; the source lends its objects while they are written, and
      // the repack copies in only what the new history reaches, so nothing left out stays behind.
      const alternates = join(gitDir, "objects", "info", "alternates");
      await mkdir(join(gitDir, "objects", "info"), { recursive: true });
      await writeFile(alternates, `${join(source.gitDir, "objects")}\n`);
      try {
        await git(["fast-import", "--quiet", "--done"], { gitDir, input: out });
        await git(["repack", "-a", "-d", "-q"], { gitDir });
      } finally {
        await rm(alternates, { force: true });
      }
    }
    return { head: await this.head(ws), commits, rewritten: dropped > 0 };
  }

  async commit(ws: string, input: CommitInput): Promise<string | null> {
    const gitDir = this.dir(ws);
    const index = join(tmpdir(), `fontego-index-${randomBytes(8).toString("hex")}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      if (input.parent) await git(["read-tree", input.parent], { gitDir, env });
      else await git(["read-tree", "--empty"], { gitDir, env });

      let records = "";
      for (const c of input.changes) {
        if (c.kind === "delete") {
          records += `0 ${ZERO_OID}\t${c.path}\0`;
        } else {
          const hash = (await gitText(["hash-object", "-w", "--stdin"], { gitDir, input: c.bytes })).trim();
          records += `${c.mode} ${hash}\t${c.path}\0`;
        }
      }
      if (records) await git(["update-index", "-z", "--index-info"], { gitDir, env, input: records });
      const tree = (await gitText(["write-tree"], { gitDir, env })).trim();

      if (input.parent) {
        const parentTree = (await gitText(["rev-parse", `${input.parent}^{tree}`], { gitDir })).trim();
        if (parentTree === tree) return null;
      }

      let message = input.message.trim() || "Update";
      const trailers = Object.entries(input.trailers ?? {}).filter(([, v]) => v);
      if (trailers.length) message += `\n\n${trailers.map(([k, v]) => `${k}: ${v.replace(/\n/g, " ")}`).join("\n")}`;
      const args = ["commit-tree", tree];
      if (input.parent) args.push("-p", input.parent);
      const commitEnv = {
        GIT_AUTHOR_NAME: input.author.name || input.author.email,
        GIT_AUTHOR_EMAIL: input.author.email,
        GIT_COMMITTER_NAME: COMMITTER.name,
        GIT_COMMITTER_EMAIL: COMMITTER.email,
      };
      const commit = (await gitText(args, { gitDir, env: commitEnv, input: `${message}\n` })).trim();

      try {
        await git(["update-ref", "-m", "workspaces: change set", MAIN, commit, input.parent ?? ZERO_OID], { gitDir });
      } catch (e) {
        if (e instanceof GitError) throw new StaleHeadError(ws);
        throw e;
      }
      return commit;
    } finally {
      await rm(index, { force: true });
    }
  }
}
