// Links and images in a line of Markdown: `[text](target "title")`, `![alt](target "title")`, and a link whose text
// holds images (`[![screenshot](a.png)](a.png)`). Found without reading the same text twice: where each "]", each end of
// a target, each quote and each end of a link's text are is worked out once per line, from its end, so any number of
// "[" costs one pass. A regular expression for a link with an image inside took a minute for a line of 20,000 "["
// (2026-11-29), and the one before it, without images, went back over the rest of the line from every "[".

/** A link or an image: its text (an image's alt), where it points, and where it ends in the line */
export interface Span {
  text: string;
  target: string;
  end: number;
}

const SPACE = /\s/;

export class Spans {
  /** For each place, the first "]" from there on; -1 for none */
  private readonly close: Int32Array;
  /** For each place, the first ")" or white space from there on: where a target ends; the line's length for none */
  private readonly stop: Int32Array;
  /** For each place, the first character from there on that isn't white space */
  private readonly solid: Int32Array;
  /** For each place, the first '"' from there on; -1 for none */
  private readonly quote: Int32Array;
  /** For each place, the "]" that ends a link's text starting there, over the images in it; -1 for none */
  private readonly textEnd: Int32Array;

  constructor(private readonly line: string) {
    const n = line.length;
    this.close = new Int32Array(n + 1).fill(-1);
    this.stop = new Int32Array(n + 1).fill(n);
    this.solid = new Int32Array(n + 1).fill(n);
    this.quote = new Int32Array(n + 1).fill(-1);
    this.textEnd = new Int32Array(n + 1).fill(-1);
    for (let i = n - 1; i >= 0; i--) {
      const c = line[i]!;
      const space = SPACE.test(c);
      this.close[i] = c === "]" ? i : this.close[i + 1]!;
      this.stop[i] = c === ")" || space ? i : this.stop[i + 1]!;
      this.solid[i] = space ? this.solid[i + 1]! : i;
      this.quote[i] = c === '"' ? i : this.quote[i + 1]!;
    }
    // Needs the others whole: an image starting at i ends further on, where its own text end is already known
    for (let i = n - 1; i >= 0; i--) {
      const img = line[i] === "]" ? null : this.image(i);
      this.textEnd[i] = line[i] === "]" ? i : img ? this.textEnd[img.end]! : this.textEnd[i + 1]!;
    }
  }

  /** `(target)` or `(target "title")` starting at `at`: the target and the place after the ")"; null if there is none */
  private target(at: number): { target: string; end: number } | null {
    if (this.line[at] !== "(") return null;
    const k = this.stop[at + 1]!;
    if (k === at + 1 || k >= this.line.length) return null;
    const target = this.line.slice(at + 1, k);
    if (this.line[k] === ")") return { target, end: k + 1 };
    const q = this.solid[k]!;
    if (this.line[q] !== '"') return null;
    const c = this.quote[q + 1]!;
    return c >= 0 && this.line[c + 1] === ")" ? { target, end: c + 2 } : null;
  }

  /** An image starting at `at`, or null */
  image(at: number): Span | null {
    if (this.line[at] !== "!" || this.line[at + 1] !== "[") return null;
    const j = this.close[at + 2]!;
    const t = j < 0 ? null : this.target(j + 1);
    return t && { text: this.line.slice(at + 2, j), target: t.target, end: t.end };
  }

  /** A link starting at `at`, whose text isn't empty, or null */
  link(at: number): Span | null {
    if (this.line[at] !== "[") return null;
    const j = this.textEnd[at + 1]!;
    const t = j <= at + 1 ? null : this.target(j + 1);
    return t && { text: this.line.slice(at + 1, j), target: t.target, end: t.end };
  }
}
