// Code spans in Markdown, found in one pass (markdown.ts draws them). No DOM, so a plain test runs it in
// JavaScriptCore, the engine Safari uses.

/** How many backticks in a row start at `i` */
export const runAt = (text: string, i: number) => {
  let j = i;
  while (text[j] === "`") j++;
  return j - i;
};

/**
 * The code span that opens at `i`: its run of backticks closes at the next run of exactly as many (CommonMark), found
 * in one pass over what follows. `misses` keeps the lengths with no closing run after an earlier opener, which none
 * after it can have either, so no text costs more than its length times the few lengths it holds. (A regular
 * expression did this before 2026-11-28, and a line of a few thousand backticks took seconds in Safari's engine.)
 */
export function codeSpan(text: string, i: number, misses: Set<number>): { from: number; to: number; end: number } | null {
  const open = runAt(text, i);
  if (misses.has(open)) return null;
  for (let j = i + open; j < text.length; ) {
    if (text[j] !== "`") {
      j++;
      continue;
    }
    const run = runAt(text, j);
    if (run === open) return { from: i + open, to: j, end: j + run };
    j += run;
  }
  misses.add(open);
  return null;
}
