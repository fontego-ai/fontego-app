import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { blobHash } from "@fontego/core";
import { GitDiskStore } from "../src/storage/git-disk.ts";
import { StaleHeadError } from "../src/storage/types.ts";
import { tempDir } from "./helpers.ts";

const dir = tempDir("fontego-storage-");
const store = new GitDiskStore(dir);
const enc = (s: string) => new TextEncoder().encode(s);
const author = { name: "Ana", email: "ana@example.org" };

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("GitDiskStore", () => {
  test("creates an empty workspace", async () => {
    await store.create("demo");
    expect(await store.exists("demo")).toBe(true);
    expect(await store.exists("nope")).toBe(false);
    expect(await store.head("demo")).toBeNull();
  });

  let first = "";
  test("writes a first commit with compare-and-swap", async () => {
    const c = await store.commit("demo", {
      parent: null,
      changes: [
        { kind: "put", path: "notes/a b.md", bytes: enc("hola mundo\n"), mode: "100644" },
        { kind: "put", path: "AGENTS.md", bytes: enc("# Rules\n"), mode: "100644" },
        { kind: "put", path: "CLAUDE.md", bytes: enc("AGENTS.md"), mode: "120000" },
      ],
      author,
      message: "First",
      trailers: { Client: "test" },
    });
    expect(c).toMatch(/^[0-9a-f]{40}$/);
    first = c!;
    expect(await store.head("demo")).toBe(first);
  });

  test("reads entries, trees and blobs", async () => {
    const e = await store.entry("demo", first, "notes/a b.md");
    expect(e?.hash).toBe(blobHash(enc("hola mundo\n")));
    expect(new TextDecoder().decode(await store.readBlob("demo", e!.hash))).toBe("hola mundo\n");
    const root = await store.tree("demo", first, "", false);
    expect(root.map((x) => `${x.type}:${x.path}`).sort()).toEqual(["blob:AGENTS.md", "blob:CLAUDE.md", "tree:notes"]);
    expect((await store.tree("demo", first, "notes", false)).map((x) => x.path)).toEqual(["notes/a b.md"]);
    expect((await store.tree("demo", first, "", true)).length).toBe(3);
    expect((await store.entry("demo", first, "CLAUDE.md"))?.mode).toBe("120000");
  });

  test("refuses to write over a head that moved", async () => {
    const stale = store.commit("demo", {
      parent: null,
      changes: [{ kind: "put", path: "x.md", bytes: enc("x"), mode: "100644" }],
      author,
      message: "stale",
    });
    await expect(stale).rejects.toBeInstanceOf(StaleHeadError);
  });

  test("returns null when nothing changes", async () => {
    const c = await store.commit("demo", {
      parent: first,
      changes: [{ kind: "put", path: "AGENTS.md", bytes: enc("# Rules\n"), mode: "100644" }],
      author,
      message: "same",
    });
    expect(c).toBeNull();
  });

  test("log, trailers, diff and grep", async () => {
    const second = await store.commit("demo", {
      parent: first,
      changes: [
        { kind: "delete", path: "AGENTS.md" },
        { kind: "put", path: "notes/c.md", bytes: enc("otra cosa con Mundo\n"), mode: "100644" },
      ],
      author,
      message: "Second\n\nwith body",
      trailers: { Client: "fontego", Token: "laptop (person)" },
    });
    const log = await store.log("demo", { rev: second!, limit: 10 });
    expect(log.length).toBe(2);
    expect(log[0]!.trailers).toEqual({ Client: "fontego", Token: "laptop (person)" });
    expect(log[0]!.author.email).toBe("ana@example.org");
    expect(log[0]!.message.startsWith("Second")).toBe(true);

    const d = await store.diff("demo", first, second!);
    expect(d.map((x) => `${x.status}:${x.path}`).sort()).toEqual(["delete:AGENTS.md", "put:notes/c.md"]);
    expect(await store.isAncestor("demo", first, second!)).toBe(true);
    expect(await store.isAncestor("demo", second!, first)).toBe(false);

    const hits = await store.grep("demo", second!, "mundo", "", 10);
    expect(hits.map((h) => h.path).sort()).toEqual(["notes/a b.md", "notes/c.md"]);
    expect(hits[0]!.line).toBe(1);
  });

  test("resolve rejects option-looking revisions", async () => {
    expect(await store.resolve("demo", "--all")).toBeNull();
    expect(await store.resolve("demo", "main")).toMatch(/^[0-9a-f]{40}$/);
  });
});
