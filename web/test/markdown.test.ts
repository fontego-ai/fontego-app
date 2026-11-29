// Code spans, links and images in the web app's Markdown (web/src/code-spans.ts, link-spans.ts): found in one pass, whatever a file holds. A plain test
// (bun test), in JavaScriptCore, the engine Safari uses, where the regular expression this replaced (2026-11-28) took
// seconds for a line of a few thousand backticks.

import { expect, test } from "bun:test";
import { codeSpan } from "../src/code-spans.ts";
import { Spans } from "../src/link-spans.ts";

const span = (text: string, at = 0) => {
  const s = codeSpan(text, at, new Set());
  return s && { code: text.slice(s.from, s.to), rest: text.slice(s.end) };
};

test("a run of backticks closes at the next run of exactly as many", () => {
  expect(span("`a` b")).toEqual({ code: "a", rest: " b" });
  expect(span("``a ` b`` c")).toEqual({ code: "a ` b", rest: " c" });
  expect(span("`a`` b")).toBeNull();
  expect(span("``a`")).toBeNull();
});

test("no line takes long, whatever its backticks", () => {
  const lines = ["`".repeat(20_000), Array.from({ length: 2000 }, (_, i) => "`".repeat((i % 60) + 1) + "x").join(""), "`a".repeat(10_000)];
  const t0 = performance.now();
  for (const line of lines) {
    const misses = new Set<number>();
    for (let i = 0; i < line.length; i++) if (line[i] === "`" && line[i - 1] !== "`") codeSpan(line, i, misses);
  }
  expect(performance.now() - t0).toBeLessThan(200);
});

// Links and images (web/src/link-spans.ts), 2026-11-29: the same text, read once whatever it holds.
const link = (text: string, at = 0) => new Spans(text).link(at);
const image = (text: string, at = 0) => new Spans(text).image(at);

test("a link: its text, its target and where it ends, with a title or without", () => {
  expect(link("[the guide](fontego/LEEME.md) next")).toEqual({ text: "the guide", target: "fontego/LEEME.md", end: 29 });
  expect(link('[a](b.md "Title") c')).toEqual({ text: "a", target: "b.md", end: 17 });
  expect(link("[](b.md)")).toBeNull();
  expect(link("[a](b c)")).toBeNull();
  expect(link("[a](b")).toBeNull();
  expect(link("[a] (b)")).toBeNull();
});

test("an image, and a link whose text is an image", () => {
  expect(image("![Sign in](capturas/1.png)")).toEqual({ text: "Sign in", target: "capturas/1.png", end: 26 });
  expect(image("![](a.png)")).toEqual({ text: "", target: "a.png", end: 10 });
  expect(link("[![shot](a.png)](a.png)")).toEqual({ text: "![shot](a.png)", target: "a.png", end: 23 });
  expect(link("[see ![x](a.png) here](b.md)")).toEqual({ text: "see ![x](a.png) here", target: "b.md", end: 28 });
  // In the middle of a line, from where it starts
  const line = "Look: ![one](1.png) and [two](2.md).";
  expect(image(line, 6)).toMatchObject({ text: "one", end: 19 });
  expect(link(line, 24)).toMatchObject({ text: "two", target: "2.md" });
});

test("no line of links or images takes long, whatever it holds", () => {
  const lines = ["[".repeat(50_000) + "]", "![".repeat(25_000) + "]", "[![a](b)".repeat(6_000) + "]", "](".repeat(25_000), "[a](b " + '"'.repeat(20_000), "[a](" + "(".repeat(50_000)];
  const t0 = performance.now();
  for (const line of lines) {
    const spans = new Spans(line);
    for (let i = 0; i < line.length; i++) {
      if (line[i] === "[") spans.link(i);
      else if (line[i] === "!") spans.image(i);
    }
  }
  expect(performance.now() - t0).toBeLessThan(500);
});
