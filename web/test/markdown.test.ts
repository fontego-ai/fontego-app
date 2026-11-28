// Code spans in the web app's Markdown (web/src/code-spans.ts): found in one pass, whatever a file holds. A plain test
// (bun test), in JavaScriptCore, the engine Safari uses, where the regular expression this replaced (2026-11-28) took
// seconds for a line of a few thousand backticks.

import { expect, test } from "bun:test";
import { codeSpan } from "../src/code-spans.ts";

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
