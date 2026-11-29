// Both additions kept (files/union.ts): what it joins, and every case where it must leave the clash as it is.

import { describe, expect, test } from "bun:test";
import { unionOfAdditions } from "../src/files/union.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const join = (base: string, current: string, incoming: string) => {
  const r = unionOfAdditions(enc(base), enc(current), enc(incoming));
  return r === null ? null : new TextDecoder().decode(r);
};

const LOG = "# Notes\n\n## 2026-11-28\nFirst.\n";

describe("both additions kept", () => {
  test("two entries added at the end at once: the workspace's first, then the incoming one", () => {
    const current = `${LOG}\n## 2026-11-29 Daniel\nAppSumo call.\n`;
    const incoming = `${LOG}\n## 2026-11-29 Joel\nPricing page.\n`;
    expect(join(LOG, current, incoming)).toBe(`${LOG}\n## 2026-11-29 Daniel\nAppSumo call.\n\n## 2026-11-29 Joel\nPricing page.\n`);
  });

  test("additions at several places, each joined where it was made", () => {
    const base = "a\nb\nc\n";
    expect(join(base, "a\n1\nb\nc\nend-1\n", "a\n2\nb\nc\nend-2\n")).toBe("a\n1\n2\nb\nc\nend-1\nend-2\n");
  });

  test("the same addition on both sides is kept once, and so is one that is the start or the end of the other", () => {
    expect(join("a\n", "a\nx\n", "a\nx\n")).toBe("a\nx\n");
    // A change sent again after its answer was lost: what it adds is already the end of what is there
    expect(join("a\n", "a\nfrom Daniel\nfrom Joel\n", "a\nfrom Joel\n")).toBe("a\nfrom Daniel\nfrom Joel\n");
    expect(join("a\n", "a\nx\n", "a\nx\ny\n")).toBe("a\nx\ny\n");
  });

  test("an empty base: both whole texts, the workspace's first", () => {
    expect(join("", "mine\n", "yours\n")).toBe("mine\nyours\n");
  });

  test("a last line without an end of line gets one before what comes after it", () => {
    expect(join("a\nb", "a\nb\nc", "a\nb\nd\n")).toBe("a\nb\nc\nd\n");
    expect(join("a\r\nb", "a\r\nb\r\nc", "a\r\nb\r\nd\r\n")).toBe("a\r\nb\r\nc\r\nd\r\n");
    // One side added at the top, the other gave the last line its end of line: both stay
    expect(join("a\nb", "top\na\nb", "a\nb\n")).toBe("top\na\nb\n");
  });

  test("bytes stay as they were, whatever the text's encoding", () => {
    const base = new Uint8Array([0xe9, 0x0a]); // "é" in Latin-1, which isn't UTF-8
    const r = unionOfAdditions(base, new Uint8Array([0xe9, 0x0a, 0x41, 0x0a]), new Uint8Array([0xe9, 0x0a, 0xc3, 0xb1, 0x0a]));
    expect([...r!]).toEqual([0xe9, 0x0a, 0x41, 0x0a, 0xc3, 0xb1, 0x0a]);
  });
});

describe("a clash stays a clash", () => {
  test("when a side took out a line of the base", () => {
    expect(join("a\nb\nc\n", "a\nc\nnew\n", "a\nb\nc\nmine\n")).toBeNull();
    expect(join("a\nb\nc\n", "a\nb\nc\nmine\n", "a\nb\n")).toBeNull();
  });

  test("when a side changed a line of the base, its end of line too", () => {
    expect(join("a\nb\n", "a\nB\nx\n", "a\nb\ny\n")).toBeNull();
    expect(join("a\nb\n", "a\r\nb\nx\n", "a\nb\ny\n")).toBeNull();
    expect(join("a\nb", "a\nb!\nx", "a\nb\ny\n")).toBeNull();
  });
});
