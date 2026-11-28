// Editing a text by pieces: each edit's old text, exactly as it is, becomes its new text. The edits apply in order,
// each on what the one before left, and either all of them apply or none does. Nothing here reads or writes a
// workspace: the operation (file-operations.ts) reads the file and writes what comes out as any write.

import type { FileEdit } from "@fontego/core";

/**
 * Why an edit can't apply: its old text isn't there (count 0), or is there more than once and the edit didn't say
 * `all`: in `count` places apart, or in places that overlap (`overlapping`, "aa" in "aaa", where changing one or the
 * other gives a different text).
 */
export class EditMismatch extends Error {
  constructor(
    /** Which edit, from 0 */
    readonly index: number,
    /** How many times its old text is there, apart from each other, when the edit runs */
    readonly count: number,
    readonly overlapping = false,
  ) {
    super(count === 0 ? "the old text isn't there" : overlapping ? "the old text is there in places that overlap" : `the old text is there ${count} times`);
  }
}

/** A result over the size a file may have, found before it is built (an `all` can multiply a file). */
export class EditTooLarge extends Error {
  constructor(
    readonly index: number,
    readonly bytes: number,
  ) {
    super(`the text would grow to ${bytes} bytes`);
  }
}

const utf8Length = (s: string) => Buffer.byteLength(s, "utf8");

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Whether a text holds only whole characters. JSON can carry half of one (`"\ud800"`), which could match half of a
 * character in the file and leave the other half alone, so an edit's texts must be whole.
 */
export const wellFormed = (s: string) => !LONE_SURROGATE.test(s);

/**
 * Where a needle is in a text, in time linear in both whatever they hold (Knuth–Morris–Pratt). The engine's indexOf
 * isn't: for a long needle that almost matches all along a repetitive text it compares the whole needle again at every
 * place (8 s for 400,000 "a" and a needle of 200,000 "a", a "b" and 200,000 "a"), and anyone who may edit a file
 * could send one. This reads each character of the text once, about 2 ms per MB.
 */
class Needle {
  /** For each length of a prefix of the needle, the longest of its proper prefixes that is also its suffix */
  private readonly fallback: Int32Array;

  constructor(readonly text: string) {
    const fallback = new Int32Array(text.length);
    for (let i = 1, k = 0; i < text.length; i++) {
      while (k > 0 && text.charCodeAt(i) !== text.charCodeAt(k)) k = fallback[k - 1]!;
      if (text.charCodeAt(i) === text.charCodeAt(k)) k++;
      fallback[i] = k;
    }
    this.fallback = fallback;
  }

  /**
   * Calls `found` with each place the needle starts in `haystack`, from the left, while it returns true. Apart, as
   * replaceAll replaces (a place starts after the one before ends), or with `overlapping` every place, also one inside
   * the one before ("aa" is twice in "aaa").
   */
  each(haystack: string, found: (at: number) => boolean, overlapping = false) {
    const p = this.text;
    const m = p.length;
    if (m > haystack.length) return;
    for (let i = 0, k = 0; i < haystack.length; i++) {
      const c = haystack.charCodeAt(i);
      while (k > 0 && c !== p.charCodeAt(k)) k = this.fallback[k - 1]!;
      if (c === p.charCodeAt(k)) k++;
      if (k === m) {
        if (!found(i - m + 1)) return;
        k = overlapping ? this.fallback[m - 1]! : 0;
      }
    }
  }

  /** How many places apart, as replaceAll would replace */
  count(haystack: string): number {
    let n = 0;
    this.each(haystack, () => (n++, true));
    return n;
  }

  /** Every place apart replaced by `by`, in one pass; the pieces are joined as they come, so none piles up. */
  replaceAll(haystack: string, by: string): string {
    const pieces: string[] = [];
    let done = "";
    let from = 0;
    this.each(haystack, (at) => {
      pieces.push(haystack.slice(from, at), by);
      from = at + this.text.length;
      if (pieces.length >= 4096) done += pieces.splice(0).join("");
      return true;
    });
    return done + pieces.join("") + haystack.slice(from);
  }
}

/**
 * Where an edit without `all` applies: the one place its old text is, or why not. A second place is looked for from
 * just after the first, so one that overlaps it counts ("aa" is twice in "aaa"); how many there are is then counted
 * apart, as all would change them.
 */
function onePlace(text: string, needle: Needle, index: number): number {
  const places: number[] = [];
  needle.each(text, (at) => places.push(at) < 2, true);
  if (places.length === 0) throw new EditMismatch(index, 0);
  if (places.length === 1) return places[0]!;
  const apart = needle.count(text);
  throw new EditMismatch(index, apart, apart < 2);
}

/**
 * Applies the edits to `text`, in order. `maxBytes` bounds what each step may grow the text to, in UTF-8 bytes,
 * checked before the step is built. Returns the new text and how many places each edit replaced.
 */
export function applyEdits(text: string, edits: readonly FileEdit[], maxBytes: number): { text: string; replaced: number[] } {
  const replaced: number[] = [];
  let bytes = utf8Length(text);
  edits.forEach((e, i) => {
    // An old text longer than the whole text isn't in it; no need to prepare its search.
    if (e.old.length > text.length) throw new EditMismatch(i, 0);
    const needle = new Needle(e.old);
    const at = e.all ? -1 : onePlace(text, needle, i);
    const count = e.all ? needle.count(text) : 1;
    if (count === 0) throw new EditMismatch(i, 0);
    // Both texts are well formed (the operation checks it), so a match never splits a character, and the bytes of the
    // result are exactly these.
    const grown = bytes + count * (utf8Length(e.new) - utf8Length(e.old));
    if (grown > maxBytes) throw new EditTooLarge(i, grown);
    text = e.all ? needle.replaceAll(text, e.new) : text.slice(0, at) + e.new + text.slice(at + e.old.length);
    bytes = grown;
    replaced.push(count);
  });
  return { text, replaced };
}
