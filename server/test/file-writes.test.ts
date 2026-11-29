// Writing one file without a copy of the workspace: write, delete, move. Each names the version it starts from, so
// a stale write fails instead of overwriting, and every rule that holds for sync holds here.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string };
let carl: { token: string };

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  carl = s.person("carl@example.org", "Carl");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "notes" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/notes/members/ana@example.org", { role: "editor" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/notes/members/carl@example.org", { role: "reader" });
});
afterAll(() => s.stop());

const write = (token: string, path: string, body: object, headers: Record<string, string> = {}) =>
  fetch(`${s.url}/v1/workspaces/notes/files/${path}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, data: (await res.json()) as any }));
const read = async (path: string) => (await s.call(ana.token, "GET", `/v1/workspaces/notes/files/${path}`)).data as string;
const hashOf = async (path: string) => (await s.call(ana.token, "GET", `/v1/workspaces/notes/files/${path}?meta=1`)).data.hash as string;

describe("writing one file", () => {
  test("without a base, only a new file; the answer gives its hash for the next edit", async () => {
    const r = await write(ana.token, "plan.md", { content: "# Plan\n\n- one\n\n- two\n" }, { "fontego-agent": "claude-code" });
    expect(r.status).toBe(201);
    expect(r.data.changes).toEqual([{ status: "put", path: "plan.md", hash: await hashOf("plan.md") }]);
    const again = await write(ana.token, "plan.md", { content: "# Other\n" });
    expect(again.status).toBe(409);
    expect(again.data.error.message).toContain("Nothing was written.");
    expect(again.data.error.hint).toContain("fontego cat notes plan.md --json");
    expect(await read("plan.md")).toBe("# Plan\n\n- one\n\n- two\n");
  });

  test("the same content again changes nothing", async () => {
    const r = await write(ana.token, "plan.md", { content: "# Plan\n\n- one\n\n- two\n", baseHash: await hashOf("plan.md") });
    expect([r.status, r.data.status]).toEqual([200, "unchanged"]);
  });

  test("an edit of a version that changed meanwhile is merged when it can be, refused when it can't", async () => {
    const base = await hashOf("plan.md");
    await write(s.adminToken, "plan.md", { content: "# Plan\n\n- one, by the admin\n\n- two\n", baseHash: base });
    const merged = await write(ana.token, "plan.md", { content: "# Plan\n\n- one\n\n- two, by Ana\n", baseHash: base });
    expect(merged.status).toBe(201);
    expect(merged.data.changes[0].merged).toBe(true);
    expect(await read("plan.md")).toBe("# Plan\n\n- one, by the admin\n\n- two, by Ana\n");
    const clash = await write(ana.token, "plan.md", { content: "# Plan\n\n- uno\n\n- two, by Ana\n", baseHash: base });
    expect(clash.status).toBe(409);
    expect(clash.data.error.hint).toContain("Read it again");
    expect(clash.data.error.details.conflicts[0]).toMatchObject({ path: "plan.md", reason: "merge" });
  });

  test("binary content, and the rules of every write: secrets, protected and rejected paths, readers", async () => {
    expect((await write(ana.token, "logo.bin", { contentBase64: Buffer.from([0, 255, 1]).toString("base64") })).status).toBe(201);
    expect((await write(ana.token, "both.md", { content: "x", contentBase64: "eA==" })).data.error.code).toBe("invalid_op");
    expect((await write(ana.token, ".env", { content: "API_KEY=1\n" })).data.error.code).toBe("secret_file");
    // Whatever its case: on macOS and Windows it is the same file
    expect((await write(ana.token, "app/.ENV", { content: "API_KEY=1\n" })).data.error.code).toBe("secret_file");
    expect((await write(ana.token, "AGENTS.md", { content: "# Mine\n" })).data.error.code).toBe("path_protected");
    expect((await write(s.adminToken, ".mcp.json", { content: "{}\n" })).data.error.code).toBe("path_rejected");
    expect((await write(carl.token, "carl.md", { content: "hi\n" })).status).toBe(403);
    expect((await write(ana.token, "bad%01name.md", { content: "x" })).data.error.code).toBe("invalid_path");
  });

  test("the change log says who wrote it and from which agent; the commit says it too", async () => {
    const changes = (await s.call(s.adminToken, "GET", "/v1/admin/audit/changes?workspace=notes")).data.changes;
    const first = changes.at(-1);
    expect(first).toMatchObject({ user: "ana@example.org", agent: "claude-code", files: 1 });
    const log = (await s.call(ana.token, "GET", "/v1/workspaces/notes/history?path=plan.md")).data.commits;
    expect(log.at(-1).message).toContain("Write plan.md");
  });
});

describe("deleting and moving one file", () => {
  test("rm needs the version it deletes; a stale one deletes nothing", async () => {
    const r = await s.call(ana.token, "DELETE", "/v1/workspaces/notes/files/logo.bin", {});
    expect([r.status, r.data.error.code]).toEqual([400, "base_required"]);
    expect(r.data.error.hint).toContain("fontego cat notes logo.bin --json");
    const stale = await s.call(ana.token, "DELETE", "/v1/workspaces/notes/files/plan.md", { baseHash: "0".repeat(40) });
    expect(stale.status).toBe(409);
    expect(await read("plan.md")).toContain("by Ana");
    const ok = await s.call(ana.token, "DELETE", "/v1/workspaces/notes/files/logo.bin", { baseHash: await hashOf("logo.bin") });
    expect(ok.data.changes).toEqual([{ status: "delete", path: "logo.bin" }]);
    expect((await s.call(ana.token, "GET", "/v1/workspaces/notes/files/logo.bin")).status).toBe(404);
  });

  test("mv to a free name; not over another file, nor onto a protected path", async () => {
    await write(ana.token, "other.md", { content: "other\n" });
    const over = await s.call(ana.token, "POST", "/v1/workspaces/notes/move", { from: "plan.md", to: "other.md", baseHash: await hashOf("plan.md") });
    expect([over.status, over.data.error.hint]).toEqual([409, "Move it to another name, or delete that file first."]);
    const protectedTo = await s.call(ana.token, "POST", "/v1/workspaces/notes/move", { from: "plan.md", to: "CLAUDE.md", baseHash: await hashOf("plan.md") });
    expect(protectedTo.data.error.code).toBe("path_protected");
    const moved = await s.call(ana.token, "POST", "/v1/workspaces/notes/move", { from: "plan.md", to: "plans/2026.md", baseHash: await hashOf("plan.md"), message: "File the plan" });
    expect(moved.status).toBe(201);
    expect(moved.data.changes.map((c: any) => [c.status, c.path])).toEqual([
      ["delete", "plan.md"],
      ["put", "plans/2026.md"],
    ]);
    expect((await s.call(ana.token, "GET", "/v1/workspaces/notes/history?path=plans/2026.md")).data.commits[0].message).toContain("File the plan");
  });

  test("an archived workspace takes none of them", async () => {
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/notes/archived");
    expect((await write(ana.token, "late.md", { content: "x\n" })).data.error.code).toBe("archived");
    expect((await s.call(ana.token, "POST", "/v1/workspaces/notes/move", { from: "other.md", to: "o.md", baseHash: await hashOf("other.md") })).data.error.code).toBe("archived");
    await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/notes/archived");
  });
});

describe("deleting several files and folders in one commit (2026-11-29)", () => {
  // Taking 27 stray files out of a workspace was 27 commits, one rm each, every one with its own hash.
  const del = (token: string, body: object) => s.call(token, "DELETE", "/v1/workspaces/tidy/files", body);
  const put = (path: string, content: string) => s.call(ana.token, "PUT", `/v1/workspaces/tidy/files/${path}`, { content });
  const headOf = async () => (await s.call(ana.token, "GET", "/v1/workspaces/tidy/tree")).data.rev as string;
  const there = async (path: string) => (await s.call(ana.token, "GET", `/v1/workspaces/tidy/files/${path}?meta=1`)).status === 200;
  const commits = async () => (await s.call(ana.token, "GET", "/v1/workspaces/tidy/history?limit=100")).data.commits.length as number;

  beforeAll(async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "tidy" });
    await s.call(s.adminToken, "PUT", "/v1/workspaces/tidy/members/ana@example.org", { role: "editor" });
    await s.call(s.adminToken, "PUT", "/v1/workspaces/tidy/members/carl@example.org", { role: "reader" });
    const ops = ["work-a/1.md", "work-a/2.md", "work-a/deep/3.md", "work-b/4.md", "keep.md", "loose-1.md", "loose-2.md", "loose-3.md"].map((path) => ({ op: "put", path, content: `${path}\n`, baseHash: null }));
    expect((await s.call(ana.token, "POST", "/v1/workspaces/tidy/changes", { baseCommit: null, ops })).status).toBe(201);
  });

  test("several files, by the commit they were read at: one commit, each only as it was there", async () => {
    const rev = await headOf();
    const before = await commits();
    const r = await del(ana.token, { paths: ["loose-1.md", "loose-2.md", "loose-3.md"], rev });
    expect(r.status).toBe(201);
    expect(r.data.changes.map((c: any) => c.path).sort()).toEqual(["loose-1.md", "loose-2.md", "loose-3.md"]);
    expect(await commits()).toBe(before + 1);
    const log = (await s.call(ana.token, "GET", "/v1/workspaces/tidy/history?limit=1")).data.commits[0];
    expect(log.message).toStartWith("Delete loose-1.md, loose-2.md and loose-3.md");
    // The same again is nothing to do: they are gone
    expect((await del(ana.token, { paths: ["loose-1.md", "loose-2.md"], rev })).data.status).toBe("unchanged");
  });

  test("a folder goes whole, with its slash or without; a file named inside it too goes once", async () => {
    const rev = await headOf();
    const r = await del(ana.token, { paths: ["work-a/", "work-a/deep/3.md", "work-b"], rev, message: "Out with the work folders" });
    expect(r.status).toBe(201);
    expect(r.data.changes.map((c: any) => c.path).sort()).toEqual(["work-a/1.md", "work-a/2.md", "work-a/deep/3.md", "work-b/4.md"]);
    expect((await s.call(ana.token, "GET", "/v1/workspaces/tidy/tree")).data.entries.map((e: any) => e.path)).toEqual(["keep.md"]);
    expect((await s.call(ana.token, "GET", "/v1/workspaces/tidy/history?limit=1")).data.commits[0].message).toStartWith("Out with the work folders");
  });

  test("anything changed since, inside a folder too, deletes nothing, and the answer says what changed", async () => {
    await s.call(ana.token, "POST", "/v1/workspaces/tidy/changes", {
      baseCommit: null,
      ops: ["old/a.md", "old/b.md", "c.md"].map((path) => ({ op: "put", path, content: "x\n", baseHash: null })),
    });
    const rev = await headOf();
    // Someone adds a file to the folder, and changes a file, after it was read
    await put("old/new.md", "mine, from later\n");
    const c = (await s.call(ana.token, "GET", "/v1/workspaces/tidy/files/c.md?meta=1")).data.hash;
    await s.call(ana.token, "PUT", "/v1/workspaces/tidy/files/c.md", { content: "changed\n", baseHash: c });
    const r = await del(ana.token, { paths: ["old", "c.md", "keep.md"], rev });
    expect([r.status, r.data.error.code]).toEqual([409, "conflict"]);
    expect(r.data.error.message).toBe(`Since ${rev.slice(0, 10)}, c.md and old/ (old/new.md is new) changed. Nothing was deleted.`);
    expect(r.data.error.hint).toContain("fontego ls tidy FOLDER -r --json");
    expect(r.data.error.details.conflicts.map((x: any) => [x.path, x.reason])).toEqual([
      ["c.md", "changed"],
      ["old", "changed"],
      ["old/new.md", "exists"],
    ]);
    for (const p of ["old/a.md", "old/new.md", "c.md", "keep.md"]) expect(await there(p)).toBe(true);
  });

  test("a path the commit doesn't have, or a commit the workspace doesn't, deletes nothing", async () => {
    const rev = (await s.call(ana.token, "GET", "/v1/workspaces/tidy/history?limit=100")).data.commits.at(-1).commit;
    await put("later.md", "later\n");
    const r = await del(ana.token, { paths: ["keep.md", "later.md"], rev });
    expect([r.status, r.data.error.code, r.data.error.details.paths]).toEqual([409, "not_in_rev", ["later.md"]]);
    expect(r.data.error.message).toBe(`later.md isn't in ${rev.slice(0, 10)}, the commit --rev names. Nothing was deleted.`);
    expect(await there("keep.md")).toBe(true);
    expect((await del(ana.token, { paths: ["keep.md"], rev: "0".repeat(40) })).data.error.code).toBe("unknown_rev");
  });

  test("one alone may go by its hash, a folder's too; several need the commit; and it takes one way, not both", async () => {
    const tree = (await s.call(ana.token, "GET", "/v1/workspaces/tidy/tree")).data.entries;
    const folder = tree.find((e: any) => e.path === "old");
    expect(folder.type).toBe("tree");
    expect((await del(ana.token, { paths: ["old"], baseHash: folder.hash })).data.changes.map((c: any) => c.path).sort()).toEqual(["old/a.md", "old/b.md", "old/new.md"]);
    const stale = await del(ana.token, { paths: "keep.md", baseHash: "0".repeat(40) });
    expect([stale.status, stale.data.error.message]).toEqual([409, "keep.md changed since you read it. Nothing was deleted."]);
    expect((await del(ana.token, { paths: ["keep.md", "later.md"], baseHash: "0".repeat(40) })).data.error.code).toBe("base_for_one");
    expect((await del(ana.token, { paths: ["keep.md"], baseHash: "0".repeat(40), rev: await headOf() })).data.error.code).toBe("base_and_rev");
    const none = await del(ana.token, { paths: ["keep.md"] });
    expect([none.status, none.data.error.code]).toEqual([400, "base_required"]);
    expect(none.data.error.hint).toContain("fontego cat tidy keep.md --json");
    // One path as a text, as CLIs from before sent it
    const hash = (await s.call(ana.token, "GET", "/v1/workspaces/tidy/files/later.md?meta=1")).data.hash;
    expect((await del(ana.token, { paths: "later.md", baseHash: hash })).data.changes).toEqual([{ status: "delete", path: "later.md" }]);
  });

  test("the rules of every write hold for each file: a protected one inside a folder, a reader, the top", async () => {
    await s.call(s.adminToken, "PUT", "/v1/workspaces/tidy/files/docs/AGENTS.md", { content: "# Rules\n" });
    await put("docs/guide.md", "guide\n");
    const rev = await headOf();
    const r = await del(ana.token, { paths: ["docs"], rev });
    expect([r.status, r.data.error.code, r.data.error.details.path]).toEqual([422, "path_protected", "docs/AGENTS.md"]);
    expect(await there("docs/guide.md")).toBe(true);
    expect((await del(carl.token, { paths: ["docs/guide.md"], rev })).status).toBe(403);
    for (const top of ["/", "", "../x", "a//b"]) expect((await del(ana.token, { paths: [top], rev })).status).toBe(400);
    expect((await del(ana.token, { paths: [], rev })).status).toBe(400);
  });
});
