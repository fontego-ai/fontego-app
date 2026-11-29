import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { blobHash } from "@fontego/core";
import { git, gitText } from "../src/git.ts";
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

    const { hits, complete } = await store.grep("demo", second!, "mundo", "", 10);
    expect(hits.map((h) => h.path).sort()).toEqual(["notes/a b.md", "notes/c.md"]);
    expect(hits[0]!.line).toBe(1);
    expect(complete).toBe(true);
    expect(await store.grep("demo", second!, "mundo", "", 1)).toMatchObject({ hits: [{ line: 1 }], complete: false });
    const files = await store.grepFiles("demo", second!, "mundo", "", 1);
    expect(files.files).toHaveLength(1);
    expect(files.total.files).toBe(2);
  });

  test("resolve rejects option-looking revisions", async () => {
    expect(await store.resolve("demo", "--all")).toBeNull();
    expect(await store.resolve("demo", "main")).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("GitDiskStore: history with its files", () => {
  const root = tempDir("fontego-history-");
  const s = new GitDiskStore(root);
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const put = (path: string, text: string, mode = "100644") => ({ kind: "put" as const, path, bytes: enc(text), mode });
  const gitDir = (ws: string) => `${root}/${ws}.git`;
  let a = "";
  let b = "";
  let side = "";
  let merge = "";
  let empty = "";

  test("each commit brings its files, in the same read", async () => {
    await s.create("h");
    a = (await s.commit("h", { parent: null, changes: [put("one.md", "1\n"), put("dir/two.md", "2\n"), put("link", "one.md", "120000")], author, message: "A" }))!;
    // A message that looks like the format's own separators and a file list must stay a message
    b = (await s.commit("h", {
      parent: a,
      changes: [{ kind: "delete", path: "dir/two.md" }, put("one.md", "1 changed\n"), put("three.md", "3\n")],
      author,
      message: "B\x1e odd\n:100644 100644 x y M\nnot a file",
      trailers: { Client: "web" },
    }))!;
    const [cb, ca] = await s.log("h", { rev: b, limit: 10, files: 100 });
    expect(cb!.message).toBe("B\x1e odd\n:100644 100644 x y M\nnot a file\n\nClient: web");
    expect(cb!.trailers).toEqual({ Client: "web" });
    expect(cb!.files).toEqual([
      { status: "deleted", path: "dir/two.md" },
      { status: "modified", path: "one.md", mode: "100644" },
      { status: "added", path: "three.md", mode: "100644" },
    ]);
    expect(cb!.filesTotal).toBe(3);
    // The first commit, against nothing; a link keeps its mode
    expect(ca!.files?.map((f) => `${f.status} ${f.path} ${f.mode}`)).toEqual(["added dir/two.md 100644", "added link 120000", "added one.md 100644"]);
    // Without files=, no files
    expect((await s.log("h", { rev: b, limit: 1 }))[0]!.files).toBeUndefined();
  });

  test("a long list is cut, and says how many there are", async () => {
    const [c] = await s.log("h", { rev: b, limit: 1, files: 2 });
    expect(c!.files!.length).toBe(2);
    expect(c!.filesTotal).toBe(3);
  });

  test("with a path, only its commits, each with all its files", async () => {
    const commits = await s.log("h", { rev: b, path: "three.md", limit: 10, files: 100 });
    expect(commits.map((c) => c.commit)).toEqual([b]);
    expect(commits[0]!.files!.map((f) => f.path)).toEqual(["dir/two.md", "one.md", "three.md"]);
  });

  test("a merge brings what it changed against its first parent; first-parent walks skip the side", async () => {
    // A side line from a, merged into b. The gate never writes merges, so they are made with plumbing, as an imported
    // history brings them.
    const blob = (await gitText(["hash-object", "-w", "--stdin"], { gitDir: gitDir("h"), input: "s\n" })).trim();
    const aTree = (await gitText(["rev-parse", `${a}^{tree}`], { gitDir: gitDir("h") })).trim();
    const bTree = (await gitText(["rev-parse", `${b}^{tree}`], { gitDir: gitDir("h") })).trim();
    const withSide = async (tree: string) => {
      const env = { GIT_INDEX_FILE: `${gitDir("h")}/tmp-index` };
      await git(["read-tree", tree], { gitDir: gitDir("h"), env });
      await git(["update-index", "--add", "--cacheinfo", `100644,${blob},side.md`], { gitDir: gitDir("h"), env });
      return (await gitText(["write-tree"], { gitDir: gitDir("h"), env })).trim();
    };
    const ids = { GIT_AUTHOR_NAME: "Bo", GIT_AUTHOR_EMAIL: "bo@example.org", GIT_COMMITTER_NAME: "Bo", GIT_COMMITTER_EMAIL: "bo@example.org" };
    side = (await gitText(["commit-tree", await withSide(aTree), "-p", a], { gitDir: gitDir("h"), env: ids, input: "Side\n" })).trim();
    merge = (await gitText(["commit-tree", await withSide(bTree), "-p", b, "-p", side], { gitDir: gitDir("h"), env: ids, input: "Merge side\n" })).trim();
    empty = (await gitText(["commit-tree", await withSide(bTree), "-p", merge], { gitDir: gitDir("h"), env: ids, input: "Nothing\n" })).trim();
    await git(["update-ref", "refs/heads/main", empty, b], { gitDir: gitDir("h") });

    const all = await s.log("h", { rev: empty, limit: 10, files: 100 });
    const byId = new Map(all.map((c) => [c.commit, c]));
    expect(byId.get(merge)!.parents).toEqual([b, side]);
    expect(byId.get(merge)!.files).toEqual([{ status: "added", path: "side.md", mode: "100644" }]);
    expect(byId.get(side)!.files).toEqual([{ status: "added", path: "side.md", mode: "100644" }]);
    expect(byId.get(empty)!.files).toEqual([]);
    expect(byId.get(empty)!.filesTotal).toBe(0);

    const line: string[] = [];
    for await (const c of s.walk("h", { rev: empty, firstParent: true })) line.push(c.commit);
    expect(line).toEqual([empty, merge, b, a]);
  });

  test("a walk leaves out what `not` reaches, goes oldest first with reverse, and stops when the reader does", async () => {
    const since: string[] = [];
    for await (const c of s.walk("h", { rev: empty, not: b, reverse: true, files: 10 })) since.push(c.commit);
    expect(since).toEqual([side, merge, empty]);
    let n = 0;
    for await (const _ of s.walk("h", { rev: empty })) if (++n === 1) break;
    expect(n).toBe(1);
    // The store goes on working after a reading cut short
    expect(await s.head("h")).toBe(empty);
  });

  test("never takes a revision for an option", async () => {
    expect(() => s.walk("h", { rev: "--all" })).toThrow();
    await expect(s.log("h", { rev: "-n1", limit: 1 })).rejects.toThrow();
  });
});
