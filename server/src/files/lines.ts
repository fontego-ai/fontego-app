// Some lines of a text file (GET /files/{path}?lines=120-200): for an agent, or the MCP, reading a long file a part at
// a time. Lines end at "\n", which stays with its line, so the parts read one after another give back the file.

/** The lines asked for: from `start`, up to `end` (null: to the end). */
export interface LineRange {
  start: number;
  end: number | null;
}

/** "120-200", "120-" or "120", as core's LineRange checks it. */
export function parseLines(text: string): LineRange {
  const [a, dash, b] = /^(\d+)(-)?(\d+)?$/.exec(text)!.slice(1);
  const start = Number(a);
  return { start, end: b !== undefined ? Number(b) : dash ? null : start };
}

/** Where each line starts, and how many lines there are: a last line without "\n" counts; an empty file has none. */
function lineStarts(bytes: Uint8Array): number[] {
  const starts: number[] = bytes.length ? [0] : [];
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0x0a && i + 1 < bytes.length) starts.push(i + 1);
  return starts;
}

/**
 * The bytes of those lines, which ones they are, and how many the file has. `end` past the last line stops at it; a
 * `start` past it gives null (nothing to read there).
 */
export function lineSlice(bytes: Uint8Array, range: LineRange): { bytes: Uint8Array; first: number; last: number; total: number } | null {
  const starts = lineStarts(bytes);
  const total = starts.length;
  if (range.start > total) return null;
  const last = Math.min(range.end ?? total, total);
  if (last < range.start) return null;
  const from = starts[range.start - 1]!;
  const to = last < total ? starts[last]! : bytes.length;
  return { bytes: bytes.subarray(from, to), first: range.start, last, total };
}
