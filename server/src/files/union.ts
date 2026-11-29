// The union of two additions (2026-11-29): in the paths a workspace lists as union (workspaces/paths.ts), two people
// who add lines at the same place of a file at once both keep theirs, the workspace's first, with no conflict copy. It
// is Git's merge=union, held to the one case where it never loses anything: neither side took out or changed a line of
// the version both started from. A line either side changed or took out is a clash, as anywhere else.
//
// It runs only when the three-way merge (git merge-file) clashed, so text added at different places has merged
// already. Bytes are compared as they are: a file is split after each "\n", read as Latin-1 (one character a byte,
// so nothing is decoded and every byte comes back), and an end of line that changes is a change.

/** A text's lines, each with its end of line; the last one may have none. */
function linesOf(bytes: Uint8Array): string[] {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

const ended = (line: string) => line.endsWith("\n");

/**
 * What a side added to the base, gap by gap (`added[i]`: the lines before the base's line i; `added[base.length]`, the
 * ones after its last), and how it ends the base's last line, when the base leaves that one without an end of line
 * and the side wrote after it. Null when the side took out or changed a line of the base: the base isn't in it, line
 * for line and in order.
 *
 * Each line of the base is matched to the first line of the side that is the same, which finds the base in the side
 * whenever it is there (a subsequence) in one pass; what the side added lands as late as it can, after the lines it
 * repeats, as appending at the end does.
 */
function additions(base: string[], side: string[]): { added: string[][]; lastEnd: string | null } | null {
  const added: string[][] = Array.from({ length: base.length + 1 }, () => []);
  let lastEnd: string | null = null;
  let j = 0;
  for (const line of side) {
    const b = base[j];
    if (b !== undefined && line === b) {
      j++;
      continue;
    }
    // The base's last line had no end of line: the side may have given it one to write after it
    if (b !== undefined && j === base.length - 1 && !ended(b) && line.startsWith(b) && /^\r?\n$/.test(line.slice(b.length))) {
      lastEnd = line.slice(b.length);
      j++;
      continue;
    }
    added[j]!.push(line);
  }
  return j === base.length ? { added, lastEnd } : null;
}

const same = (a: string[], b: string[], at = 0) => a.every((line, i) => line === b[at + i]);

/**
 * What goes in one gap: both additions, the workspace's first; or one when the other is the same, or is how it starts
 * or ends (a change sent again after its answer was lost adds nothing twice).
 */
function both(current: string[], incoming: string[]): string[] {
  const [long, short] = current.length >= incoming.length ? [current, incoming] : [incoming, current];
  if (same(short, long) || same(short, long, long.length - short.length)) return long;
  return [...current, ...incoming];
}

/**
 * Both additions kept, the current version's (the workspace's) before the incoming one's, at every place either side
 * added lines; null when a side took out or changed a line of the base, or a file isn't text the way this reads it.
 */
export function unionOfAdditions(base: Uint8Array, current: Uint8Array, incoming: Uint8Array): Uint8Array | null {
  const b = linesOf(base);
  const ours = additions(b, linesOf(current));
  const theirs = additions(b, linesOf(incoming));
  if (!ours || !theirs) return null;
  const out: string[] = [];
  // A line without an end of line gets one before anything goes after it, in the style the text had just before
  const add = (line: string) => {
    const prev = out.at(-1);
    if (prev !== undefined && !ended(prev)) out[out.length - 1] = prev + (out.at(-2)?.endsWith("\r\n") ? "\r\n" : "\n");
    out.push(line);
  };
  for (let i = 0; i <= b.length; i++) {
    for (const line of both(ours.added[i]!, theirs.added[i]!)) add(line);
    if (i === b.length) break;
    const line = b[i]!;
    const end = i === b.length - 1 && !ended(line) ? (ours.lastEnd ?? theirs.lastEnd ?? "") : "";
    add(line + end);
  }
  return new Uint8Array(Buffer.from(out.join(""), "latin1"));
}
