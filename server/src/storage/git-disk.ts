// Storage adapter "disk": one bare Git repository per workspace under <dataDir>/repos/<slug>.git.

import { lstat, mkdir, open, readdir, readFile, rm, stat, statfs, utimes, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Commit, CommitFile, SearchFile, SearchHit, SyncChange, TreeEntry } from "@fontego/core";
import { blobHash } from "@fontego/core";
import { git, GitError, gitStream, gitText, splitNul, stripSignedCommits, ZERO_OID } from "../git.ts";
import { matcher, ontoOldHead, unquotePath, withoutPaths, type WithoutPaths } from "./rewrite.ts";
import {
  NoRoomError,
  RepoBusyError,
  StaleHeadError,
  type CommitInput,
  type HistoryRewrite,
  type MarkerCommit,
  type PutBack,
  type PutBackInput,
  type RemovalOutcome,
  type RemovalPlan,
  type RemoveFromHistoryInput,
  type RewrittenCommit,
  type Entry,
  type HistorySource,
  type ImportedHistory,
  type KeepFile,
  type LogOptions,
  type ObjectStats,
  type PackMode,
  type PackOutcome,
  type RepoStore,
  type WalkOptions,
} from "./types.ts";

const MAIN = "refs/heads/main";
const COMMITTER = { name: "fontego-server", email: "server@fontego.invalid" };
/** Where a history written again waits, apart, until main moves to it; and where a removal's copy comes back to */
const REWRITE = "refs/fontego/rewrite";
const UNDO = "refs/fontego/undo";
/** Paths reach git as they are, never as patterns */
const LITERAL = { GIT_LITERAL_PATHSPECS: "1" };
/** The empty file: many paths have it, so it never counts as something taken out */
const EMPTY_BLOB = blobHash(new Uint8Array(0));

/**
 * What a pack may take, so a small server keeps serving while it runs: one thread, a delta window of 128 MiB and a
 * cache of 64 MiB (unbounded by default, per thread, one thread per CPU), and files over 64 MiB stored whole, never
 * compared with others. Every repack goes with them, the import's too.
 */
export const PACK_LIMITS = ["-c", "pack.threads=1", "-c", "pack.windowMemory=128m", "-c", "pack.deltaCacheSize=64m", "-c", "core.bigFileThreshold=64m"];

/** The lock of a pack, in the repository: one pack at a time, across processes */
const PACK_LOCK = "fontego-pack.lock";
/** Its holder touches it this often, and a lock left untouched this long is stale: a pid says nothing once a container starts again */
const LOCK_BEAT_MS = 30_000;
export const LOCK_STALE_MS = 120_000;
/** A temporary file of git's this old belongs to nothing running any more: a pack or an object cut short */
export const LEFTOVER_MS = 3_600_000;
const MIB = 1024 * 1024;

/** The room a pack needs: the new packs are written before the old ones and the loose copies go. */
export function packRoom(stats: ObjectStats, mode: PackMode): number {
  const bytes = stats.loose.bytes + (mode === "full" ? stats.packed.bytes : 0);
  return Math.ceil(bytes * 1.1) + 64 * MIB;
}

async function freeBytesOf(dir: string): Promise<number | null> {
  try {
    const fs = await statfs(dir);
    return fs.bavail * fs.bsize;
  } catch {
    return null;
  }
}

/** Who holds a lock that still beats, or null: none, or a stale one. */
async function lockHolder(path: string): Promise<string | null> {
  try {
    const st = await stat(path);
    if (Date.now() - st.mtimeMs > LOCK_STALE_MS) return null;
    const [pid, host] = (await readFile(path, "utf8")).trim().split(" ");
    return pid ? `pid ${pid}${host ? ` on ${host}` : ""}` : "another process";
  } catch {
    return null;
  }
}

/** Takes the lock of a pack, beating while it is held; or says who holds it. A stale lock is taken over. */
async function takeLock(path: string): Promise<{ release(): Promise<void> } | { holder: string }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const file = await open(path, "wx", 0o600);
      try {
        await file.writeFile(`${process.pid} ${hostname()}\n`);
      } finally {
        await file.close();
      }
      const beat = setInterval(() => void utimes(path, new Date(), new Date()).catch(() => {}), LOCK_BEAT_MS);
      beat.unref?.();
      return {
        async release() {
          clearInterval(beat);
          await rm(path, { force: true });
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const holder = await lockHolder(path);
      if (holder) return { holder };
      await rm(path, { force: true });
    }
  }
  return { holder: "another process" };
}

/** Files in a folder whose name starts so and that nothing has touched for LEFTOVER_MS, by name. */
async function oldFiles(dir: string, test: (name: string) => boolean): Promise<Array<{ name: string; bytes: number }>> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: Array<{ name: string; bytes: number }> = [];
  for (const name of names.filter(test)) {
    try {
      const st = await stat(join(dir, name));
      if (st.isFile() && Date.now() - st.mtimeMs > LEFTOVER_MS) out.push({ name, bytes: st.size });
    } catch {}
  }
  return out;
}

/** The whole packs a repack cut short left under their temporary name (".tmp-<pid>-pack-<hash>.pack"), which git reads as packs. */
const leftoverPacks = (packDir: string) => oldFiles(packDir, (n) => n.startsWith(".tmp-") && n.endsWith(".pack"));

/**
 * Removes what git left halfway and nothing reads: a pack being written ("tmp_pack_..." and its index), an object
 * being written ("tmp_obj_..."). Only old ones: a write or a pack running now has its own, fresh.
 */
async function sweepHalfWritten(gitDir: string): Promise<void> {
  const objects = join(gitDir, "objects");
  const dirs = [join(objects, "pack"), objects];
  for (const name of await readdir(objects).catch(() => [] as string[])) if (/^[0-9a-f]{2}$/.test(name)) dirs.push(join(objects, name));
  for (const dir of dirs) {
    for (const f of await oldFiles(dir, (n) => n.startsWith("tmp_"))) await rm(join(dir, f.name), { force: true });
  }
}

/**
 * After a full pack, the leftover packs of a repack cut short that are still there: git keeps one whose name (its
 * contents' hash) is that of a pack it just wrote, as the same pack. Those, and only those, go.
 */
async function dropLeftoverTwins(packDir: string): Promise<void> {
  const names = await readdir(packDir).catch(() => [] as string[]);
  for (const name of names) {
    const twin = /^\.tmp-\d+-pack-([0-9a-f]{40,64})\.pack$/.exec(name);
    if (!twin || !names.includes(`pack-${twin[1]}.pack`)) continue;
    const base = name.slice(0, -".pack".length);
    for (const other of names) if (other.startsWith(`${base}.`)) await rm(join(packDir, other), { force: true });
  }
}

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

/** A commit of a tree on a parent, by its author, with the server as committer and the trailers last. */
async function writeCommit(gitDir: string, tree: string, parent: string | null, input: MarkerCommit): Promise<string> {
  let message = input.message.trim() || "Update";
  const trailers = Object.entries(input.trailers ?? {}).filter(([, v]) => v);
  if (trailers.length) message += `\n\n${trailers.map(([k, v]) => `${k}: ${v.replace(/\n/g, " ")}`).join("\n")}`;
  const args = ["commit-tree", tree];
  if (parent) args.push("-p", parent);
  const env = {
    GIT_AUTHOR_NAME: input.author.name || input.author.email,
    GIT_AUTHOR_EMAIL: input.author.email,
    GIT_COMMITTER_NAME: COMMITTER.name,
    GIT_COMMITTER_EMAIL: COMMITTER.email,
  };
  return (await gitText(args, { gitDir, env, input: `${message}\n` })).trim();
}

/** The marks fast-import gave (":12 <id>" lines), by mark. */
async function readMarks(file: string): Promise<Map<number, string>> {
  const marks = new Map<number, string>();
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    const m = /^:(\d+) ([0-9a-f]{40,64})$/.exec(line.trim());
    if (m) marks.set(Number(m[1]), m[2]!);
  }
  return marks;
}

/**
 * A branch as fast-export gives it to be written again: each commit with its id, files by their hash (they are
 * already in the repository), messages and their encoding as they are, onto the ref apart.
 */
async function exportForRewrite(gitDir: string, revs: string[]): Promise<Uint8Array> {
  const args = ["fast-export", "--no-data", "--show-original-ids", "--reencode=no", "--signed-tags=strip", ...(await stripSignedCommits()), "--use-done-feature"];
  return (await git([...args, "--reference-excluded-parents", `--refspec=${MAIN}:${REWRITE}`, ...revs], { gitDir })).stdout;
}

/** Writes a stream with fast-import and gives its marks. */
async function importStream(gitDir: string, stream: Uint8Array): Promise<Map<number, string>> {
  const marks = join(tmpdir(), `fontego-marks-${randomBytes(8).toString("hex")}`);
  try {
    await git(["fast-import", "--quiet", "--done", `--export-marks=${marks}`], { gitDir, input: stream });
    return await readMarks(marks);
  } finally {
    await rm(marks, { force: true });
  }
}

export interface DiskStoreOptions {
  /** The free bytes of the disk that holds a folder, null when it can't be read (tests give theirs) */
  freeBytes?: (dir: string) => Promise<number | null>;
}

export class GitDiskStore implements RepoStore {
  readonly kind = "disk";
  /** The packs this process runs, to stop one when its repository goes */
  private readonly packing = new Map<string, { stop: AbortController; done: Promise<unknown> }>();
  /** Repositories being removed: no pack starts on them */
  private readonly removing = new Set<string>();
  private readonly freeBytes: (dir: string) => Promise<number | null>;

  constructor(
    private readonly root: string,
    opts: DiskStoreOptions = {},
  ) {
    this.freeBytes = opts.freeBytes ?? freeBytesOf;
  }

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
    this.removing.add(ws);
    try {
      // A pack of it here stops, its git processes and all; one in another process would go on writing into it
      const running = this.packing.get(ws);
      if (running) {
        running.stop.abort();
        await running.done.catch(() => {});
      }
      const holder = await lockHolder(join(this.dir(ws), PACK_LOCK));
      if (holder) throw new RepoBusyError(ws, holder);
      await rm(this.dir(ws), { recursive: true, force: true });
    } finally {
      this.removing.delete(ws);
    }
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
        await git([...PACK_LIMITS, "repack", "-a", "-d", "-q"], { gitDir });
      } finally {
        await rm(alternates, { force: true });
      }
    }
    return { head: await this.head(ws), commits, rewritten: dropped > 0 };
  }

  async objects(ws: string): Promise<ObjectStats | null> {
    if (!(await this.exists(ws))) return null;
    const gitDir = this.dir(ws);
    // "count: 12", "size: 48" (KiB on disk), "in-pack", "packs", "size-pack", "garbage", "size-garbage"
    const v: Record<string, number> = {};
    for (const line of (await gitText(["count-objects", "-v"], { gitDir })).split("\n")) {
      const [k, n] = line.split(": ");
      if (k && n !== undefined) v[k] = Number(n) || 0;
    }
    const kib = (k: string) => (v[k] ?? 0) * 1024;
    return {
      loose: { objects: v.count ?? 0, bytes: kib("size") },
      packed: { packs: v.packs ?? 0, objects: v["in-pack"] ?? 0, bytes: kib("size-pack") },
      leftovers: (await leftoverPacks(join(gitDir, "objects", "pack"))).length,
      garbage: { files: v.garbage ?? 0, bytes: kib("size-garbage") },
    };
  }

  /**
   * `git repack -d`, alone ("loose": the loose objects a ref or a reflog reaches, into a new pack) or with `--cruft`
   * ("full": what they reach into one pack, the rest into another), never with an expiry: nothing is dropped, so a
   * write in flight, whose objects nothing reaches yet, never loses one. Refs only move forward here, so what a ref
   * reached stays reached, and git takes a loose copy away only once it is in a pack. Writes don't wait: no lock
   * of theirs is taken. Before it, what git left halfway an hour ago or more goes; after a full one, the packs a repack
   * cut short left as copies of the new one. `-n`: no update-server-info, nothing serves Git's dumb HTTP.
   */
  async pack(ws: string, mode: PackMode, opts: { signal?: AbortSignal } = {}): Promise<PackOutcome> {
    if (this.removing.has(ws)) return { status: "missing" };
    if (this.packing.has(ws)) return { status: "busy", holder: `this process (pid ${process.pid})` };
    // Known before anything is awaited, so a second pack here, or a removal, sees it at once
    const stop = new AbortController();
    const job = this.packLocked(ws, mode, opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal);
    this.packing.set(ws, { stop, done: job });
    try {
      return await job;
    } finally {
      this.packing.delete(ws);
    }
  }

  private async packLocked(ws: string, mode: PackMode, signal: AbortSignal): Promise<PackOutcome> {
    if (!(await this.exists(ws))) return { status: "missing" };
    const gitDir = this.dir(ws);
    const lock = await takeLock(join(gitDir, PACK_LOCK));
    if ("holder" in lock) return { status: "busy", holder: lock.holder };
    try {
      const started = performance.now();
      await sweepHalfWritten(gitDir);
      const before = await this.objects(ws);
      if (!before) return { status: "missing" };
      const need = packRoom(before, mode);
      const free = await this.freeBytes(gitDir);
      if (free !== null && free < need) return { status: "no_room", need, free };
      await git([...PACK_LIMITS, "repack", "-d", "-n", "-q", ...(mode === "full" ? ["--cruft"] : [])], { gitDir, signal });
      if (mode === "full") await dropLeftoverTwins(join(gitDir, "objects", "pack"));
      const after = (await this.objects(ws)) ?? before;
      return { status: "packed", mode, before, after, seconds: Math.round((performance.now() - started) / 100) / 10 };
    } finally {
      await lock.release();
    }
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

      const commit = await writeCommit(gitDir, tree, input.parent, input);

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

  async list(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const slugs = names.filter((n) => n.endsWith(".git")).map((n) => n.slice(0, -4));
    const there = await Promise.all(slugs.map((s) => this.exists(s)));
    return slugs.filter((_, i) => there[i]).sort();
  }

  async refs(ws: string): Promise<Record<string, string>> {
    const out = await gitText(["for-each-ref", "--format=%(objectname) %(refname)"], { gitDir: this.dir(ws) });
    return parseRefs(out);
  }

  async size(ws: string): Promise<number> {
    let bytes = 0;
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.isFile()) bytes += (await lstat(p).catch(() => null))?.size ?? 0; // an object packed meanwhile
      }
    };
    await walk(this.dir(ws));
    return bytes;
  }

  async bundle(ws: string, file: string): Promise<Record<string, string> | null> {
    const gitDir = this.dir(ws);
    // Refs only ever come, never go: a repository with none now may have some when the bundle starts, never the reverse
    if (!Object.keys(await this.refs(ws)).length) return null;
    await git(["bundle", "create", "--quiet", file, "--all"], { gitDir, env: BUNDLE_CONFIG });
    // What went in, which may be newer than what was listed above. HEAD is a name for main, not a ref of its own.
    const refs = parseRefs(await gitText(["bundle", "list-heads", file], { gitDir }));
    delete refs.HEAD;
    return refs;
  }

  async fromBundle(ws: string, file: string | null): Promise<Record<string, string>> {
    if (await this.exists(ws)) throw new Error(`${ws} already has a repository; a backup only goes into an empty place.`);
    await this.create(ws);
    if (file) await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", file, "+refs/*:refs/*"], { gitDir: this.dir(ws), env: UNBUNDLE_CONFIG });
    return this.refs(ws);
  }

  async removalPlan(ws: string, paths: string[]): Promise<RemovalPlan | null> {
    return (await this.readRemoval(ws, paths))?.plan ?? null;
  }

  /** The whole history read once without `paths`: what goes, and the stream to write it again. */
  private async readRemoval(ws: string, paths: string[]): Promise<{ plan: RemovalPlan; stream: WithoutPaths } | null> {
    const gitDir = this.dir(ws);
    const head = await this.head(ws);
    if (!head) return null;
    const stream = withoutPaths(await exportForRewrite(gitDir, [MAIN]), paths);
    const only = new Set<string>();
    let versions = 0;
    for (const hashes of stream.removed.values()) {
      versions += hashes.size;
      for (const h of hashes) if (!stream.kept.has(h) && h !== EMPTY_BLOB) only.add(h);
    }
    const blobs = new Map<string, number>();
    if (only.size) {
      const out = await gitText(["cat-file", "--batch-check=%(objectname) %(objectsize)"], { gitDir, input: `${[...only].join("\n")}\n` });
      for (const line of out.split("\n")) {
        const [hash, size] = line.split(" ");
        if (hash && size && /^\d+$/.test(size)) blobs.set(hash, Number(size));
      }
    }
    const plan: RemovalPlan = {
      head,
      missing: paths.filter((p) => !stream.matched.has(p)),
      files: [...stream.removed.keys()].sort(),
      versions,
      blobs,
      bytes: [...blobs.values()].reduce((a, b) => a + b, 0),
      commits: stream.commits.filter((c) => c.changes || !c.kept).length,
      dropped: stream.commits.filter((c) => !c.kept).length,
      total: stream.commits.length,
    };
    return { plan, stream };
  }

  /** What the repository's objects take on disk */
  private async diskBytes(ws: string): Promise<number> {
    const o = await this.objects(ws);
    return o ? o.loose.bytes + o.packed.bytes + o.garbage.bytes : 0;
  }

  /** Holds the repository's pack lock for one job: nothing packs it, and it can't be removed, meanwhile. */
  private async holding<T>(ws: string, job: (gitDir: string) => Promise<T>): Promise<T> {
    const gitDir = this.dir(ws);
    if (!(await this.exists(ws))) throw new Error(`${ws} has no repository.`);
    const lock = await takeLock(join(gitDir, PACK_LOCK));
    if ("holder" in lock) throw new RepoBusyError(ws, lock.holder);
    try {
      return await job(gitDir);
    } finally {
      await lock.release();
    }
  }

  async removeFromHistory(ws: string, input: RemoveFromHistoryInput): Promise<RemovalOutcome> {
    return this.holding(ws, async (gitDir) => {
      await this.dropRewriteRefs(ws);
      await sweepHalfWritten(gitDir);
      const read = await this.readRemoval(ws, input.paths);
      if (!read) throw new Error(`${ws} has no commits.`);
      const { plan, stream } = read;
      if (!plan.files.length) throw new Error(`Nothing of ${input.paths.join(", ")} is in the history of ${ws}.`);
      if (!stream.commits.some((c) => c.kept)) throw new Error(`Taking ${input.paths.join(", ")} out would leave ${ws} without a commit.`);
      // Room for the copy (about what the repository takes) and the new pack (what stays), before the old one goes
      const before = await this.diskBytes(ws);
      const need = Math.ceil((before + Math.max(0, before - plan.bytes)) * 1.1) + 64 * MIB;
      const free = await this.freeBytes(gitDir);
      if (free !== null && free < need) throw new NoRoomError(need, free);
      const copied = await this.bundle(ws, input.copy);
      if (copied?.[MAIN] !== plan.head) throw new Error(`The copy of ${ws} doesn't hold its head; nothing was changed.`);
      try {
        const marks = await importStream(gitDir, stream.out);
        const tip = await this.resolve(ws, REWRITE);
        if (!tip) throw new Error(`The history of ${ws} without ${input.paths.join(", ")} wasn't written.`);
        const map: RewrittenCommit[] = [];
        for (const c of stream.commits) {
          const now = c.becomes === null ? null : (marks.get(c.becomes) ?? null);
          if (c.becomes !== null && now === null) throw new Error(`Commit ${c.original} has no new id.`);
          if (now !== c.original) map.push({ old: c.original, new: now, kept: c.kept });
        }
        await this.checkRewrite(gitDir, plan.head, tip, input.paths);
        const tree = (await gitText(["rev-parse", `${tip}^{tree}`], { gitDir })).trim();
        const newHead = await writeCommit(gitDir, tree, tip, input.marker(plan));
        const rewrite: HistoryRewrite = { ...plan, commits: map.length, oldHead: plan.head, tip, newHead, map };
        await input.ready(rewrite);
        await this.moveMain(ws, newHead, plan.head, "fontego: paths taken out of the history");
        await this.dropRewriteRefs(ws);
        await input.moved(rewrite);
        await this.dropUnreachable(gitDir);
        return { rewrite, before, after: await this.diskBytes(ws) };
      } finally {
        await this.dropRewriteRefs(ws);
      }
    });
  }

  /**
   * Before main moves: nothing of `paths` is in any commit of the new history, and its last commit is the old head
   * without them, exactly.
   */
  private async checkRewrite(gitDir: string, oldHead: string, tip: string, paths: string[]) {
    const touching = (await gitText(["rev-list", "--count", "--full-history", tip, "--", ...paths], { gitDir, env: LITERAL })).trim();
    if (touching !== "0") throw new Error(`The new history still has ${paths.join(", ")} in ${touching} commit(s); nothing was changed.`);
    const under = matcher(paths);
    const differ = splitNul(await gitText(["diff-tree", "-r", "-z", "--no-renames", "--name-only", oldHead, tip], { gitDir }));
    const other = differ.filter((p) => p && under(p) === null);
    if (other.length) throw new Error(`The new history differs from the old one in ${other.slice(0, 3).join(", ")} too; nothing was changed.`);
  }

  /** Main from one commit to another, only if it is still at the first. */
  private async moveMain(ws: string, to: string, from: string, reason: string) {
    try {
      await git(["update-ref", "-m", reason, MAIN, to, from], { gitDir: this.dir(ws) });
    } catch (e) {
      if (e instanceof GitError) throw new StaleHeadError(ws);
      throw e;
    }
  }

  /**
   * What no ref reaches any more goes from the disk: the reflogs first (each entry keeps the commit before it alive),
   * then one pack of what is reached, then any loose object left. Only with every write held: an object a write has
   * stored, and no ref reaches yet, would go too.
   */
  private async dropUnreachable(gitDir: string) {
    await git(["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"], { gitDir });
    await git([...PACK_LIMITS, "repack", "-a", "-d", "-n", "-q"], { gitDir });
    await git(["prune", "--expire=now"], { gitDir });
    await dropLeftoverTwins(join(gitDir, "objects", "pack"));
  }

  async forgetUnreachable(ws: string): Promise<number> {
    return this.holding(ws, async (gitDir) => {
      await this.dropRewriteRefs(ws);
      await this.dropUnreachable(gitDir);
      return this.diskBytes(ws);
    });
  }

  async dropRewriteRefs(ws: string): Promise<void> {
    if (!(await this.exists(ws))) return;
    const gitDir = this.dir(ws);
    for (const ref of [REWRITE, UNDO]) {
      if (await this.resolve(ws, ref)) await git(["update-ref", "-d", ref], { gitDir });
    }
  }

  async putBack(ws: string, input: PutBackInput): Promise<PutBack> {
    return this.holding(ws, async (gitDir) => {
      await this.dropRewriteRefs(ws);
      const head = await this.head(ws);
      if (!head) throw new Error(`${ws} has no commits.`);
      if (head !== input.marker && !(await this.isAncestor(ws, input.marker, head))) {
        throw new Error(`The history of ${ws} doesn't go on from the removal's commit any more.`);
      }
      // The copy comes back in whole before anything goes
      const need = Math.ceil((await stat(input.copy)).size * 1.1) + 64 * MIB;
      const free = await this.freeBytes(gitDir);
      if (free !== null && free < need) throw new NoRoomError(need, free);
      try {
        await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", input.copy, `+${MAIN}:${UNDO}`], { gitDir, env: UNBUNDLE_CONFIG });
        if ((await this.resolve(ws, UNDO)) !== input.oldHead) throw new Error(`The copy doesn't hold the history of ${ws} from before the removal.`);
        let tip = input.oldHead;
        let map: RewrittenCommit[] = [];
        if (head !== input.marker) {
          // What was written after the removal, each commit's changes again, on top of the old head
          const after = withoutPaths(await exportForRewrite(gitDir, [`^${input.marker}`, MAIN]), []);
          const marks = await importStream(gitDir, ontoOldHead(after.out, input.marker, input.oldHead));
          const rewritten = await this.resolve(ws, REWRITE);
          if (!rewritten) throw new Error(`The commits written after the removal didn't go back on top.`);
          tip = rewritten;
          map = after.commits.map((c) => ({ old: c.original, new: marks.get(c.mark) ?? null, kept: true }));
        }
        const tree = (await gitText(["rev-parse", `${tip}^{tree}`], { gitDir })).trim();
        const newHead = await writeCommit(gitDir, tree, tip, input.putBack);
        const done: PutBack = { head, parent: tip, newHead, map };
        await input.ready(done);
        await this.moveMain(ws, newHead, head, "fontego: a removal from the history undone");
        return done;
      } finally {
        await this.dropRewriteRefs(ws);
      }
    });
  }
}

/** "<hash> <ref>" lines, as for-each-ref and bundle list-heads give them. */
function parseRefs(text: string): Record<string, string> {
  const refs: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const at = line.indexOf(" ");
    if (at > 0) refs[line.slice(at + 1)] = line.slice(0, at);
  }
  return refs;
}

/** Git config for one command, without touching the repository's own (git 2.31 on). */
function gitConfig(pairs: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(Object.keys(pairs).length) };
  Object.entries(pairs).forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

/**
 * A bundle runs while the server does, in its memory and CPU (in a container, its limits): it never searches for
 * deltas (window 0) and uses one thread. Objects already packed go in as they are, deltas included; loose ones go in
 * whole, each compressed on its own, one at a time. Packing them better is the repository's upkeep, not the backup's.
 */
const BUNDLE_CONFIG = gitConfig({ "pack.window": "0", "pack.threads": "1" });

/** A restored repository is one pack, as the bundle brought it, with nothing started after the fetch. */
const UNBUNDLE_CONFIG = gitConfig({ "fetch.unpackLimit": "1", "gc.auto": "0", "maintenance.auto": "false" });
