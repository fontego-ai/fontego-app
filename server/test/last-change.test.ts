// The last change of each file and folder (GET /tree?last=1): one walk per workspace that is kept, extended when the
// head moves on, stopped by its budget without making anything up.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { TreeResponse } from "@fontego/core";
import { git, gitText } from "../src/git.ts";
import { LastChanges } from "../src/files/last-change.ts";
import { GitDiskStore } from "../src/storage/git-disk.ts";
import type { WalkOptions } from "../src/storage/types.ts";
import { startTestServer, tempDir, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string; id: number };

/** One change set, each edit naming the version it starts from */
async function put(ws: string, files: Record<string, string | null>, message: string, token = ana.token) {
  const ops = [];
  for (const [path, content] of Object.entries(files)) {
    const meta = await s.call(token, "GET", `/v1/workspaces/${ws}/files/${path}?meta=1`);
    const baseHash = meta.status === 200 ? (meta.data.hash as string) : null;
    ops.push(content === null ? { op: "delete", path, baseHash } : { op: "put", path, content, baseHash });
  }
  const r = await s.call(token, "POST", `/v1/workspaces/${ws}/changes`, { baseCommit: null, message, ops });
  expect(r.status).toBe(201);
  return r.data.commit as string;
}

const tree = async (query: string, token = ana.token) => (await s.call(token, "GET", `/v1/workspaces/notes/tree?last=1${query}`)).data as TreeResponse;
const lastOf = (t: TreeResponse) => Object.fromEntries(t.entries.map((e) => [e.path, e.last?.subject ?? null]));

/** The walks asked of the store while `fn` runs */
async function walks(fn: () => Promise<unknown>): Promise<WalkOptions[]> {
  const repos = s.ctx.repos;
  const seen: WalkOptions[] = [];
  const realWalk = repos.walk.bind(repos);
  repos.walk = (ws, opts) => (seen.push(opts), realWalk(ws, opts));
  try {
    await fn();
  } finally {
    repos.walk = realWalk;
  }
  return seen;
}

let first = "";
beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "notes" })).status).toBe(201);
  expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/notes/members/ana@example.org", { role: "editor" })).status).toBe(200);
  first = await put("notes", { "README.md": "r\n", "clients/a/context.md": "a\n", "clients/b/context.md": "b\n", "old.md": "o\n" }, "Start");
  await put("notes", { "clients/a/context.md": "a2\n" }, "Update client a");
  await put("notes", { "old.md": null }, "Remove the old note");
});
afterAll(() => s.stop());

describe("the last change of each entry", () => {
  test("each entry and the folder listed, from one walk: a folder's is the newest below it, a deletion counts", async () => {
    const top = await tree("");
    expect(lastOf(top)).toEqual({ "README.md": "Start", clients: "Update client a" });
    expect(top.last!.subject).toBe("Remove the old note");
    expect(top.lastComplete).toBe(true);
    expect(top.entries.find((e) => e.path === "README.md")!.last).toEqual({
      commit: first,
      date: expect.any(String),
      subject: "Start",
      author: { name: "Ana", email: "ana@example.org" },
      by: { user: { id: ana.id, name: "Ana", email: "ana@example.org", photoUrl: null }, agent: null, client: "api", credential: { type: "session", id: expect.any(Number), kind: "cli", label: "test-machine" } },
    });
    const clients = await tree("&path=clients");
    expect(lastOf(clients)).toEqual({ "clients/a": "Update client a", "clients/b": "Start" });
    expect(clients.last!.subject).toBe("Update client a");
    expect(lastOf(await tree("&recursive=1"))).toEqual({ "README.md": "Start", "clients/a/context.md": "Update client a", "clients/b/context.md": "Start" });
    // Without last=1, nothing of it
    expect((await s.call(ana.token, "GET", "/v1/workspaces/notes/tree")).data).toEqual({ rev: expect.any(String), entries: expect.any(Array) });
  });

  test("the walk is kept: asking again reads nothing, and after a write only the new commits", async () => {
    expect(await walks(() => tree("&path=clients/a"))).toEqual([]);
    const head = await s.ctx.repos.head("notes");
    await put("notes", { "clients/b/context.md": "b2\n" }, "Update client b");
    const read = await walks(async () => expect(lastOf(await tree("&path=clients"))).toEqual({ "clients/a": "Update client a", "clients/b": "Update client b" }));
    expect(read).toEqual([{ rev: (await s.ctx.repos.head("notes"))!, not: head!, firstParent: true, files: expect.any(Number) }]);
  });

  test("as it was at an older commit, without touching the walk of the head", async () => {
    expect(lastOf(await tree(`&rev=${first}`))).toEqual({ "README.md": "Start", clients: "Start", "old.md": "Start" });
    expect(await walks(() => tree(""))).toEqual([]);
  });

  test("an empty workspace has none, and that is complete; a non-member gets the same 404 as without last=1", async () => {
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "empty" })).status).toBe(201);
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/empty/tree?last=1")).data).toEqual({ rev: null, entries: [], last: null, lastComplete: true });
    const cy = s.person("cy@example.org");
    const withLast = await s.call(cy.token, "GET", "/v1/workspaces/notes/tree?last=1");
    expect(withLast.status).toBe(404);
    expect(withLast.data).toEqual((await s.call(cy.token, "GET", "/v1/workspaces/notes/tree")).data);
  });
});

describe("LastChanges on a long history", () => {
  const root = tempDir("fontego-last-");
  const store = new GitDiskStore(root);
  const enc = (t: string) => new TextEncoder().encode(t);
  const author = { name: "Ana", email: "ana@example.org" };
  let head = "";
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("a call reads at most its budget; what it didn't reach has none, and the next call reads on", async () => {
    await store.create("long");
    let parent: string | null = null;
    parent = await store.commit("long", { parent, changes: [{ kind: "put", path: "first.md", bytes: enc("1\n"), mode: "100644" }], author, message: "First" });
    for (let i = 0; i < 5; i++) parent = await store.commit("long", { parent, changes: [{ kind: "put", path: "busy.md", bytes: enc(`${i}\n`), mode: "100644" }], author, message: `Busy ${i}` });
    head = parent!;
    const last = new LastChanges(store, 2);
    const one = await last.find("long", head, ["busy.md", "first.md", ""], { keep: true });
    expect(one.complete).toBe(false);
    expect([...one.of.keys()].sort()).toEqual(["", "busy.md"]);
    expect(one.of.get("busy.md")!.message).toBe("Busy 4");
    const two = await last.find("long", head, ["first.md"], { keep: true });
    expect(two.complete).toBe(false);
    const three = await last.find("long", head, ["first.md"], { keep: true });
    expect(three.complete).toBe(true);
    expect(three.of.get("first.md")!.message).toBe("First");
    // What is kept of a commit is without its files: an import's first commit can list a hundred thousand
    expect(three.of.get("first.md")!.files).toBeUndefined();
  });

  test("on the line the head moved along, a merge counts for what it brought", async () => {
    // A side line from the first commit, merged: made with plumbing, as an imported history brings it.
    const dir = `${root}/long.git`;
    const [firstCommit] = (await gitText(["rev-list", "--max-parents=0", head], { gitDir: dir })).trim().split("\n");
    const blob = (await gitText(["hash-object", "-w", "--stdin"], { gitDir: dir, input: "side\n" })).trim();
    const env = { GIT_INDEX_FILE: `${dir}/tmp-index` };
    const withSide = async (rev: string) => {
      await git(["read-tree", rev], { gitDir: dir, env });
      await git(["update-index", "--add", "--cacheinfo", `100644,${blob},side.md`], { gitDir: dir, env });
      return (await gitText(["write-tree"], { gitDir: dir, env })).trim();
    };
    const ids = { GIT_AUTHOR_NAME: "Bo", GIT_AUTHOR_EMAIL: "bo@example.org", GIT_COMMITTER_NAME: "Bo", GIT_COMMITTER_EMAIL: "bo@example.org" };
    const side = (await gitText(["commit-tree", await withSide(firstCommit!), "-p", firstCommit!], { gitDir: dir, env: ids, input: "On the side\n" })).trim();
    const merge = (await gitText(["commit-tree", await withSide(head), "-p", head, "-p", side], { gitDir: dir, env: ids, input: "Merge the side\n" })).trim();
    await git(["update-ref", "refs/heads/main", merge, head], { gitDir: dir });
    const found = await new LastChanges(store).find("long", merge, ["side.md", "busy.md", ""], { keep: false });
    expect(found.complete).toBe(true);
    expect(found.of.get("side.md")!.commit).toBe(merge);
    expect(found.of.get("")!.commit).toBe(merge);
    expect(found.of.get("busy.md")!.message).toBe("Busy 4");
  });
});
