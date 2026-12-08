// Taking files and folders out of a whole history: the `git fast-export --no-data --show-original-ids` stream of one
// branch, written again without them, for `git fast-import` (git-disk.ts runs git on both sides; this only reads one
// stream and writes the other, so it is tested on its own).
//
// Every "M" and "D" line of a path taken out goes. A commit left with no change goes too, unless it is a merge or had
// no change to begin with (a commit that only marked something, as a removal's own): the activity would otherwise
// fill with commits that change nothing. Whatever named a commit that went names the one it now stands for, its
// parent's (or nothing, when nothing before it is left: the next commit starts the history).

/** One commit of the stream, and what becomes of it. */
export interface StreamCommit {
  /** Its mark in the stream ("mark :12") */
  mark: number;
  /** Its id before */
  original: string;
  /** Whether it stays */
  kept: boolean;
  /** The mark of the commit it is in the new history: its own, the one it stands for once gone, or null (nothing left) */
  becomes: number | null;
  /** Whether its id changes: it lost something, or a commit before it did */
  changes: boolean;
}

export interface WithoutPaths {
  /** The stream for fast-import */
  out: Uint8Array;
  /** Every commit, in the order of the stream (parents first) */
  commits: StreamCommit[];
  /** Each path taken out, with every version (blob) it had */
  removed: Map<string, Set<string>>;
  /** Every blob a line that stays still names: those stay in the repository */
  kept: Set<string>;
  /** The paths asked for that matched something */
  matched: Set<string>;
}

/** Which of the paths asked for a path falls under: itself, or a folder above it. */
export function matcher(asked: Iterable<string>): (path: string) => string | null {
  const set = new Set(asked);
  return (path) => {
    if (set.has(path)) return path;
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      const folder = path.slice(0, i);
      if (set.has(folder)) return folder;
    }
    return null;
  };
}

/** A path as fast-export writes it: as is, or in double quotes with C escapes (octal for every non-ASCII byte). */
export function unquotePath(token: string): string {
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

const pathOf = (token: string): string | null => {
  try {
    return unquotePath(token);
  } catch {
    return null; // not UTF-8: no workspace path can be it
  }
};

/** A commit being read: its lines up to the message as they came, then what it says of its parents and files. */
interface Pending {
  ref: string;
  mark: number | null;
  original: string;
  head: Uint8Array[];
  from: string | null;
  merges: string[];
  /** Its file lines that stay */
  ops: Uint8Array[];
  /** How many file lines it had */
  had: number;
  /** Whether it lost a line */
  lost: boolean;
}

/**
 * Writes the stream again without `asked` (paths as the workspace has them: a file, or a folder with everything below
 * it). The stream is a branch's, from `fast-export --no-data --show-original-ids`, without renames or copies.
 */
export function withoutPaths(input: Uint8Array, asked: string[]): WithoutPaths {
  const match = matcher(asked);
  const text = new TextDecoder();
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const commits: StreamCommit[] = [];
  const byMark = new Map<number, StreamCommit>();
  const removed = new Map<string, Set<string>>();
  const kept = new Set<string>();
  const matched = new Set<string>();
  let pending: Pending | null = null;
  // A "reset" waiting for the "from" that may follow it
  let reset: { ref: string } | null = null;

  /** What a parent named in the stream is now: ":N" (a mark, its own or the one it stands for), an id, or null */
  const now = (ref: string): string | null => {
    if (!ref.startsWith(":")) return ref;
    const c = byMark.get(Number(ref.slice(1)));
    if (!c) return ref;
    return c.becomes === null ? null : `:${c.becomes}`;
  };
  const changed = (ref: string) => {
    if (!ref.startsWith(":")) return false;
    const c = byMark.get(Number(ref.slice(1)));
    return c ? c.changes || !c.kept : false;
  };

  const flushReset = (from: string | null) => {
    if (!reset) return;
    const target = from === null ? null : now(from);
    // A reset to a commit that went, with nothing before it: the ref starts again empty
    parts.push(enc.encode(`reset ${reset.ref}\n${target ? `from ${target}\n` : ""}\n`));
    reset = null;
  };

  const finish = () => {
    const c = pending;
    if (!c) return;
    pending = null;
    const merge = c.merges.length > 0;
    const goes = !merge && c.had > 0 && c.ops.length === 0;
    const parentsChanged = [c.from, ...c.merges].some((p) => p !== null && changed(p));
    let from = c.from === null ? null : now(c.from);
    const merges: string[] = [];
    for (const m of c.merges) {
      const to = now(m);
      if (to !== null && to !== from && !merges.includes(to)) merges.push(to);
    }
    if (from === null && merges.length) from = merges.shift()!;
    const commit: StreamCommit = {
      mark: c.mark ?? 0,
      original: c.original,
      kept: !goes,
      becomes: goes ? (from?.startsWith(":") ? Number(from.slice(1)) : null) : c.mark,
      changes: c.lost || parentsChanged,
    };
    if (goes && from !== null && !from.startsWith(":")) {
      // It stands for a commit the stream doesn't carry (an id): nothing to mark it with, so it stays
      commit.kept = true;
      commit.becomes = c.mark;
    }
    commits.push(commit);
    if (c.mark !== null) byMark.set(c.mark, commit);
    if (!commit.kept) return;
    // A commit left without a parent starts the history again: on a ref that already has commits, a reset first
    if (from === null) parts.push(enc.encode(`reset ${c.ref}\n`));
    parts.push(...c.head);
    if (from !== null) parts.push(enc.encode(`from ${from}\n`));
    for (const m of merges) parts.push(enc.encode(`merge ${m}\n`));
    parts.push(...c.ops, enc.encode("\n"));
  };

  let i = 0;
  while (i < input.length) {
    const nl = input.indexOf(10, i);
    const end = nl < 0 ? input.length : nl;
    const lineBytes = input.subarray(i, Math.min(end + 1, input.length));
    const line = text.decode(input.subarray(i, end));
    if (line.startsWith("data ")) {
      const stop = end + 1 + Number(line.slice(5));
      const block = input.subarray(i, stop);
      if (pending) pending.head.push(block);
      else parts.push(block);
      i = stop;
      continue;
    }
    i = end + 1;

    if (reset) {
      if (line.startsWith("from ")) {
        flushReset(line.slice(5));
        continue;
      }
      flushReset(null);
    }

    if (pending) {
      if (line.startsWith("mark :")) {
        pending.mark = Number(line.slice(6));
        pending.head.push(lineBytes);
        continue;
      }
      if (line.startsWith("original-oid ")) {
        pending.original = line.slice(13);
        pending.head.push(lineBytes);
        continue;
      }
      if (line.startsWith("author ") || line.startsWith("committer ") || line.startsWith("encoding ")) {
        pending.head.push(lineBytes);
        continue;
      }
      if (line.startsWith("from ")) {
        pending.from = line.slice(5);
        continue;
      }
      if (line.startsWith("merge ")) {
        pending.merges.push(line.slice(6));
        continue;
      }
      if (line.startsWith("M ")) {
        // "M <mode> <hash> <path>"
        const [, mode = "", hash = ""] = line.split(" ", 3);
        const path = pathOf(line.slice(4 + mode.length + hash.length));
        pending.had++;
        const under = path === null ? null : match(path);
        if (under !== null) {
          matched.add(under);
          pending.lost = true;
          if (mode !== "160000") {
            const versions = removed.get(path!) ?? new Set<string>();
            versions.add(hash);
            removed.set(path!, versions);
          }
          continue;
        }
        if (mode !== "160000") kept.add(hash);
        pending.ops.push(lineBytes);
        continue;
      }
      if (line.startsWith("D ")) {
        const path = pathOf(line.slice(2));
        pending.had++;
        const under = path === null ? null : match(path);
        if (under !== null) {
          matched.add(under);
          pending.lost = true;
          continue;
        }
        pending.ops.push(lineBytes);
        continue;
      }
      if (line.startsWith("R ") || line.startsWith("C ")) throw new Error("The history stream has renames or copies, which it is never asked for.");
      if (line === "deleteall") {
        pending.had++;
        pending.ops.push(lineBytes);
        continue;
      }
      // A blank line, or the next command: this commit is whole
      finish();
      if (line === "") continue;
    }

    if (line.startsWith("commit ")) {
      pending = { ref: line.slice(7), mark: null, original: "", head: [lineBytes], from: null, merges: [], ops: [], had: 0, lost: false };
      continue;
    }
    if (line.startsWith("reset ")) {
      reset = { ref: line.slice(6) };
      continue;
    }
    if (line === "" && end >= input.length) continue;
    parts.push(lineBytes);
  }
  finish();
  flushReset(null);
  return { out: Buffer.concat(parts), commits, removed, kept, matched };
}

/**
 * The stream of commits written after a removal, to put on top of the history from before it: whatever named the
 * removal's own commit (`from <id>`, as `--reference-excluded-parents` writes a parent left out) names the head from
 * before instead. Their files are the changes each made, so on top of the old head they leave what was taken out as
 * it was, with every later change.
 */
export function ontoOldHead(input: Uint8Array, marker: string, oldHead: string): Uint8Array {
  const text = new TextDecoder();
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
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
    if (line === `from ${marker}` || line === `merge ${marker}`) parts.push(enc.encode(`${line.slice(0, line.indexOf(" "))} ${oldHead}\n`));
    else parts.push(input.subarray(i, Math.min(end + 1, input.length)));
    i = end + 1;
  }
  return Buffer.concat(parts);
}
