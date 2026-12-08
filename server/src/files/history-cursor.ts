// Where a page of a workspace's history (GET /history) ends, as the API hands it back: the commit the first page read
// from, the path it was about, and how many commits of that history came before. A commit and everything it reaches
// never change, so from a fixed commit the same history comes back in the same order, and a place in it stays where
// it was however many commits are made on top: those belong to the newest page, never to the next one. `git log
// --skip` walks the commits before the place without printing them.
//
// Opaque to clients; only a place, so a cursor changed by hand moves where the page starts and nothing else.

export interface HistoryCursor {
  /** The commit the first page started from: a full id */
  rev: string;
  /** The file or folder of that history ("" for the whole workspace), as normalizePrefix writes it */
  path: string;
  /** How many commits of that history the pages before gave */
  skip: number;
}

/** The most a cursor skips: beyond any history this server keeps, and short enough to stay a safe number for git. */
const MAX_SKIP = 999_999_999;

export const encodeHistoryCursor = (c: HistoryCursor) => Buffer.from(`${c.rev}:${c.skip}:${c.path}`).toString("base64url");

export function decodeHistoryCursor(text: string): HistoryCursor | null {
  const m = /^([0-9a-f]{40}|[0-9a-f]{64}):(\d{1,9}):(.*)$/s.exec(Buffer.from(text, "base64url").toString("utf8"));
  if (!m) return null;
  const skip = Number(m[2]);
  return skip > MAX_SKIP ? null : { rev: m[1]!, skip, path: m[3]! };
}
