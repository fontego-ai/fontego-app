// Taking paths out of a workspace's whole history (removals/): what it would take out, doing it with writes held, the
// space freed, every commit id a client holds still leading somewhere, the content that went refused when it comes
// back, the change log and the activity following the new commits, undoing it from its copy, and a server that stops
// halfway.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { blobHash } from "@fontego/core";
import { git, gitText } from "../src/git.ts";
import { GitDiskStore } from "../src/storage/git-disk.ts";
import { NoRoomError, type HistoryRewrite } from "../src/storage/types.ts";
import { makeGitRepo, openStream, startTestServer, tempDir, type TestServer } from "./helpers.ts";

let s: TestServer;
beforeAll(() => {
  s = startTestServer();
});
afterAll(() => s.stop());

const enc = (t: string) => new TextEncoder().encode(t);
const hash = (t: string) => blobHash(enc(t));
const gitDirOf = (ws: string) => join(s.dir, "repos", `${ws}.git`);
const has = async (ws: string, oid: string) => (await git(["cat-file", "-e", oid], { gitDir: gitDirOf(ws), ok: [0, 1, 128] })).code === 0;

/** Writes a file whole: a new one, or an edit of the version there now */
async function put(ws: string, path: string, content: string, token = s.adminToken) {
  const meta = await s.call(token, "GET", `/v1/workspaces/${ws}/files/${path}?meta=1`);
  return s.call(token, "PUT", `/v1/workspaces/${ws}/files/${path}`, { content, ...(meta.status === 200 ? { baseHash: meta.data.hash } : {}) });
}
const removals = `/v1/admin/workspaces`;
const remove = (ws: string, paths: string[] | string, extra: Record<string, unknown> = { confirm: true }) => s.call(s.adminToken, "POST", `${removals}/${ws}/history/removals`, { paths, ...extra });
const head = (ws: string) => s.ctx.repos.head(ws);
const log = async (ws: string, path?: string) => (await s.call(s.adminToken, "GET", `/v1/workspaces/${ws}/history?limit=100&files=1${path ? `&path=${encodeURIComponent(path)}` : ""}`)).data.commits as Array<{ commit: string; message: string; files?: Array<{ path: string }> }>;

/** A workspace with a history: notes, a secret added and changed, a folder of private files, and notes changed between. */
async function workspace(ws: string) {
  expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: ws })).status).toBe(201);
  const c: Record<string, string> = {};
  c.notes = (await put(ws, "notes.md", "first notes\n")).data.commit;
  c.secret = (await put(ws, "config/secret.txt", "password=hunter2\n")).data.commit;
  c.notes2 = (await put(ws, "notes.md", "first notes\nmore\n")).data.commit;
  c.secret2 = (await put(ws, "config/secret.txt", "password=hunter3\n")).data.commit;
  c.priv = (await put(ws, "private/a.txt", "a private thing\n")).data.commit;
  c.priv2 = (await put(ws, "private/deep/b.txt", "another one\n")).data.commit;
  c.notes3 = (await put(ws, "notes.md", "first notes\nmore\nand more\n")).data.commit;
  for (const id of Object.values(c)) expect(id).toMatch(/^[0-9a-f]{40}$/);
  return c;
}

describe("what it would take out", () => {
  test("without confirm, or with check: the numbers, and nothing changes", async () => {
    const c = await workspace("look");
    const before = await head("look");
    for (const extra of [{}, { confirm: true, check: true }]) {
      const r = await remove("look", ["config/secret.txt", "private", "nowhere.md"], extra);
      expect(r.status).toBe(200);
      // The 4 commits that only changed them go, and the 2 others after the first of them get new ids
      expect(r.data).toMatchObject({ id: null, workspace: "look", status: "check", paths: ["config/secret.txt", "private", "nowhere.md"], missing: ["nowhere.md"], files: 3, versions: 4, commits: 6, dropped: 4, total: 7, copy: null, undoable: false });
      expect(r.data.bytes).toBeGreaterThan(0);
      expect(r.data.sample.sort()).toEqual(["config/secret.txt", "private/a.txt", "private/deep/b.txt"]);
      expect(r.data.summary).toBe("Nothing was removed. It would take config/secret.txt and private/ (3 file(s), 4 version(s), 62 B) out of every commit of look: 6 of its 7 commit(s) would change, 4 of them go.");
      expect(r.data.next).toBe("Do it: fontego admin history remove look config/secret.txt private nowhere.md --yes");
    }
    expect(await head("look")).toBe(before);
    expect(await has("look", c.secret!)).toBe(true);
    expect((await s.call(s.adminToken, "GET", `${removals}/look/history/removals`)).data).toEqual({ workspace: "look", removals: [] });
  });

  test("paths that were never there, the whole workspace, and paths that aren't paths", async () => {
    await workspace("odd");
    const none = await remove("odd", ["nowhere.md", "gone/"]);
    expect(none.status).toBe(422);
    expect(none.data.error.code).toBe("not_in_history");
    const all = await remove("odd", ["notes.md", "config", "private"]);
    expect(all.status).toBe(422);
    expect(all.data.error.code).toBe("nothing_left");
    for (const bad of [["../etc/passwd"], ["/abs"], [""], []]) expect((await remove("odd", bad)).status).toBe(400);
    expect((await remove("nobody", ["x"])).status).toBe(404);
    const ana = s.person("ana-odd@example.org");
    expect((await s.call(ana.token, "POST", `${removals}/odd/history/removals`, { paths: ["notes.md"] })).status).toBe(403);
    expect(await head("odd")).not.toBeNull();
  });
});

describe("taking paths out", () => {
  let c: Record<string, string>;
  let removal: any;
  let oldHead: string;

  test("every commit without them, writes held meanwhile, and the space freed", async () => {
    c = await workspace("main");
    oldHead = (await head("main"))!;
    // A big secret, so the space freed shows
    const big = Array.from({ length: 20000 }, (_, i) => `secret line ${i} ${(i * 7919).toString(36)}`).join("\n");
    c.big = (await put("main", "private/big.txt", big)).data.commit;
    c.after = (await put("main", "notes.md", "first notes\nmore\nand more\nlast\n")).data.commit;
    oldHead = (await head("main"))!;
    const secretBlob = hash("password=hunter2\n");
    expect(await has("main", secretBlob)).toBe(true);

    // The queue held by a write in flight: the removal waits for it, and the workspace takes no new write meanwhile
    let release!: () => void;
    const held = s.ctx.queue.run("main", () => new Promise<void>((r) => (release = r)));
    const going = remove("main", ["config/secret.txt", "private"]);
    while (!s.ctx.removals.rewriting("main")) await Bun.sleep(5);
    const refused = await put("main", "notes.md", "written while it runs\n");
    expect(refused.status).toBe(503);
    expect(refused.data.error.code).toBe("history_rewriting");
    expect(refused.data.error.hint).toContain("Try again");
    // Reading goes on
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/main/files/notes.md")).status).toBe(200);
    // A second one waits for the first
    const second = await remove("main", ["notes.md"]);
    expect(second.status).toBe(409);
    release();
    await held;
    const r = await going;
    expect(r.status).toBe(200);
    removal = r.data;
    expect(removal).toMatchObject({ id: 1, status: "done", files: 4, missing: [], undoable: true, error: null });
    expect(removal.disk.after).toBeLessThan(removal.disk.before);
    expect(removal.copy.bytes).toBeGreaterThan(0);
    expect(s.ctx.removals.rewriting("main")).toBe(false);

    // Nothing of them in any commit, everything else as it was, and their contents gone from the disk
    const now = (await head("main"))!;
    expect(now).not.toBe(oldHead);
    expect((await gitText(["rev-list", "--count", "--all", "--", "config/secret.txt", "private"], { gitDir: gitDirOf("main") })).trim()).toBe("0");
    expect(await has("main", secretBlob)).toBe(false);
    expect(await has("main", oldHead)).toBe(false);
    expect((await gitText(["fsck", "--full", "--strict", "--no-dangling"], { gitDir: gitDirOf("main") })).trim()).toBe("");
    const tree = (await s.call(s.adminToken, "GET", "/v1/workspaces/main/tree?recursive=1")).data.entries.map((e: { path: string }) => e.path);
    expect(tree).toEqual(["notes.md"]);
    expect(await (await fetch(`${s.url}/v1/workspaces/main/files/notes.md`, { headers: { authorization: `Bearer ${s.adminToken}` } })).text()).toBe("first notes\nmore\nand more\nlast\n");
    // Writes go on
    expect((await put("main", "notes.md", "after it\n")).status).toBe(201);
  });

  test("the history reads the new commits: the ones that only changed them went, and the removal's own on top", async () => {
    const commits = await log("main");
    const messages = commits.map((x) => x.message.split("\n")[0]);
    expect(messages[1]).toBe("Remove config/secret.txt and private/ from the history");
    expect(commits[1]!.message).toContain("Taken out of every commit: 4 file(s), 5 version(s)");
    expect(commits[1]!.files ?? []).toEqual([]);
    // 4 writes of notes (one after), plus the removal's: the 5 that only changed what went are gone
    expect(commits.filter((x) => x.message.startsWith("Remove ")).length).toBe(1);
    expect(commits.length).toBe(6);
    for (const x of commits) for (const f of x.files ?? []) expect(f.path).toBe("notes.md");
    // The activity follows the history, and its line says who did it
    const activity = (await s.call(s.adminToken, "GET", "/v1/activity?workspace=main&limit=50")).data.commits as Array<{ commit: string; message: string; by: { user: { email: string } | null } }>;
    expect(activity.map((a) => a.commit)).toEqual(commits.map((x) => x.commit));
    expect(activity[1]!.by.user?.email).toBe("admin@example.org");
  });

  test("a commit id from before still leads to the commit it became", async () => {
    const atNotes2 = await s.call(s.adminToken, "GET", `/v1/workspaces/main/files/notes.md?rev=${c.notes2}`);
    expect(atNotes2.status).toBe(200);
    expect(atNotes2.data).toBe("first notes\nmore\n");
    expect(atNotes2.res.headers.get("x-rev")).not.toBe(c.notes2);
    // A short id too, and one that only added what went is the commit before it
    expect((await s.call(s.adminToken, "GET", `/v1/workspaces/main/files/notes.md?rev=${c.secret!.slice(0, 10)}`)).data).toBe("first notes\n");
    // Nothing of what went, at any of them
    expect((await s.call(s.adminToken, "GET", `/v1/workspaces/main/files/config/secret.txt?rev=${c.secret2}`)).status).toBe(404);
    expect((await s.call(s.adminToken, "GET", `/v1/workspaces/main/history?rev=${c.priv2}`)).status).toBe(200);
    // A history cursor from before can't count its pages the same any more
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/main/files/notes.md?rev=0000000")).status).toBe(404);
  });

  test("a copy synced before gets what changed, never a reset, and the paths that went", async () => {
    for (const since of [oldHead, c.priv!]) {
      const r = (await s.call(s.adminToken, "GET", `/v1/workspaces/main/sync?since=${since}`)).data;
      expect(r.reset).toBe(false);
      expect(r.removed).toEqual(["config/secret.txt", "private"]);
      expect(r.changes.map((x: { path: string }) => x.path)).toEqual(["notes.md"]);
    }
    // A commit from before any of them is the same commit: that copy never had them
    const early = (await s.call(s.adminToken, "GET", `/v1/workspaces/main/sync?since=${c.notes}`)).data;
    expect(early).toMatchObject({ reset: false, changes: [{ path: "notes.md" }] });
    expect(early.removed).toBeUndefined();
    const fresh = (await s.call(s.adminToken, "GET", `/v1/workspaces/main/sync?since=${await head("main")}`)).data;
    expect(fresh.removed).toBeUndefined();
  });

  test("what went is refused when it comes back: the same content, or a change made from it; other content goes in", async () => {
    const back = await put("main", "config/secret.txt", "password=hunter3\n");
    expect(back.status).toBe(422);
    expect(back.data.error.code).toBe("removed_from_history");
    expect(back.data.error.details).toEqual({ path: "config/secret.txt" });
    // Elsewhere too: it is the content that went, not the path
    expect((await put("main", "elsewhere.txt", "password=hunter2\n")).data.error.code).toBe("removed_from_history");
    // An edit of the old version, from a copy that still has it
    const edit = await s.call(s.adminToken, "POST", "/v1/workspaces/main/changes", {
      baseCommit: oldHead,
      message: "edit",
      ops: [{ op: "put", path: "private/a.txt", content: "a private thing, edited\n", baseHash: hash("a private thing\n") }],
    });
    expect(edit.status).toBe(422);
    expect(edit.data.error.code).toBe("removed_from_history");
    expect((await put("main", "config/secret.txt", "password=from-a-vault\n")).status).toBe(201);
  });

  test("listed, with its copy until its date, and the live event", async () => {
    const list = (await s.call(s.adminToken, "GET", `${removals}/main/history/removals`)).data;
    expect(list.removals.length).toBe(1);
    expect(list.removals[0]).toMatchObject({ id: 1, status: "done", by: { email: "admin@example.org" } });
    expect(Date.parse(list.removals[0].copy.until)).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    const dir = join(s.dir, "removals");
    expect(readdirSync(dir).length).toBe(1);
  });
});

describe("who hears of it", () => {
  test("its readers, and the workspace's own streams (fontego watch): running, then done with its commit", async () => {
    await workspace("heard");
    const ana = s.person("ana-heard@example.org");
    const bo = s.person("bo-heard@example.org");
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/heard/members/ana-heard@example.org", { role: "reader" })).status).toBe(200);
    const person = await openStream(s.url, ana.token);
    const watch = await openStream(s.url, ana.token, "/v1/workspaces/heard/events");
    const outsider = await openStream(s.url, bo.token);
    await person.next("ready");
    await watch.next("ready");
    await outsider.next("ready");
    expect((await remove("heard", ["private"])).data.status).toBe("done");
    for (const stream of [person, watch]) {
      expect(await stream.next("history", (d) => d.status === "running")).toEqual({ type: "history", workspace: "heard", removal: 1, status: "running", paths: ["private"] });
      const commit = await stream.next("commit");
      expect(commit).toMatchObject({ workspace: "heard", commit: await head("heard"), changes: [], message: "Remove private/ from the history" });
      expect(await stream.next("history", (d) => d.status === "done")).toMatchObject({ removal: 1, status: "done" });
    }
    await Bun.sleep(50);
    expect(outsider.got.filter((g) => g.data.workspace === "heard")).toEqual([]);
    for (const stream of [person, watch, outsider]) stream.close();
  });
});

describe("undoing it from its copy", () => {
  test("the old history back, with what was written since on top; the old ids are themselves again", async () => {
    const c = await workspace("undo");
    const oldHead = (await head("undo"))!;
    const r = await remove("undo", ["private"]);
    expect(r.data.status).toBe("done");
    const written = (await put("undo", "after.md", "written after\n")).data.commit;
    expect(written).toBeString();
    expect((await s.call(s.adminToken, "POST", `${removals}/undo/history/removals/1/undo`, {})).status).toBe(400); // confirm
    const u = await s.call(s.adminToken, "POST", `${removals}/undo/history/removals/1/undo`, { confirm: true });
    expect(u.status).toBe(200);
    expect(u.data).toMatchObject({ status: "undone", undoable: false, copy: null });
    const now = (await head("undo"))!;
    // The old head is an ancestor again, every old commit is itself, and after.md is on top
    expect(await s.ctx.repos.isAncestor("undo", oldHead, now)).toBe(true);
    expect((await s.call(s.adminToken, "GET", `/v1/workspaces/undo/files/private/a.txt?rev=${c.priv}`)).data).toBe("a private thing\n");
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/undo/files/after.md")).data).toBe("written after\n");
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/undo/files/private/deep/b.txt")).data).toBe("another one\n");
    expect((await log("undo"))[0]!.message).toStartWith("Put private/ back in the history");
    // Its content may come back, and the copy is gone
    expect((await put("undo", "private/a.txt", "a private thing\n")).status).toBe(200); // the same: unchanged
    expect(existsSync(join(s.dir, "removals", String(s.ctx.workspaces.get("undo")!.id), "1"))).toBe(false);
    const again = await s.call(s.adminToken, "POST", `${removals}/undo/history/removals/1/undo`, { confirm: true });
    expect(again.status).toBe(409);
  });

  test("only the last one, and only while its copy is there", async () => {
    await workspace("twice");
    expect((await remove("twice", ["private"], { confirm: true, keepDays: 0 })).data).toMatchObject({ status: "done", copy: null, undoable: false });
    expect((await remove("twice", ["config"])).data.status).toBe("done");
    expect((await s.call(s.adminToken, "POST", `${removals}/twice/history/removals/1/undo`, { confirm: true })).data.error.code).toBe("not_last");
    const drop = await s.call(s.adminToken, "DELETE", `${removals}/twice/history/removals/2/copy`, { confirm: true });
    expect(drop.status).toBe(200);
    expect(drop.data.copy).toBeNull();
    expect((await s.call(s.adminToken, "POST", `${removals}/twice/history/removals/2/undo`, { confirm: true })).data.error.code).toBe("no_copy");
  });

  test("a commit id from before two removals leads through both", async () => {
    const c = (await s.call(s.adminToken, "GET", `/v1/workspaces/twice/files/notes.md?rev=${(await log("twice")).at(-1)!.commit}`)).data;
    expect(c).toBe("first notes\n");
    const r = (await s.call(s.adminToken, "GET", `/v1/workspaces/twice/sync?since=${(await workspaceIds("twice"))[0]}`)).data;
    expect(r.reset).toBe(false);
  });
});

/** The first commit ids a workspace had, from the change log of its removals: what an old copy holds */
async function workspaceIds(ws: string): Promise<string[]> {
  const id = s.ctx.workspaces.get(ws)!.id;
  return (s.ctx.db.query("SELECT old_id FROM history_map WHERE workspace_id = ? AND removal = 1").all(id) as Array<{ old_id: string }>).map((r) => r.old_id);
}

describe("in the last commit, with conversations, and when the workspace goes", () => {
  test("what only the last commit added: the removal's commit sits on the one before", async () => {
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "last" })).status).toBe(201);
    const first = (await put("last", "a.md", "a\n")).data.commit;
    const oops = (await put("last", "oops.env.txt", "TOKEN=abc\n")).data.commit;
    const r = await remove("last", ["oops.env.txt"]);
    expect(r.data).toMatchObject({ status: "done", dropped: 1 });
    const [top, before] = await log("last");
    expect(top!.message).toStartWith("Remove oops.env.txt");
    expect(before!.commit).toBe(first); // nothing before it changed
    const sync = (await s.call(s.adminToken, "GET", `/v1/workspaces/last/sync?since=${oops}`)).data;
    expect(sync).toMatchObject({ reset: false, removed: ["oops.env.txt"], changes: [] });
  });

  test("a workspace with conversations keeps them", async () => {
    await workspace("talk");
    const started = await s.call(s.adminToken, "POST", "/v1/workspaces/talk/conversations", { title: "About the notes", text: "Look at notes.md" });
    expect(started.status).toBe(201);
    expect((await remove("talk", ["private"])).data.status).toBe("done");
    const list = (await s.call(s.adminToken, "GET", "/v1/conversations?workspace=talk")).data;
    expect(list.conversations.length).toBe(1);
  });

  test("a workspace being rewritten can't be deleted, and its copies go with it", async () => {
    await workspace("bye");
    expect((await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/bye/archived")).status).toBe(200);
    let release!: () => void;
    const held = s.ctx.queue.run("bye", () => new Promise<void>((r) => (release = r)));
    const going = remove("bye", ["private"]);
    while (!s.ctx.removals.rewriting("bye")) await Bun.sleep(5);
    const refused = await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/bye", { confirm: "bye" });
    expect(refused.status).toBe(409);
    expect(refused.data.error.code).toBe("history_rewriting");
    release();
    await held;
    expect((await going).data.status).toBe("done");
    const id = s.ctx.workspaces.get("bye")!.id;
    expect(existsSync(join(s.dir, "removals", String(id)))).toBe(true);
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/bye", { confirm: "bye" })).status).toBe(200);
    expect(existsSync(join(s.dir, "removals", String(id)))).toBe(false);
  });
});

describe("a server that stops halfway", () => {
  test("after main moved: the change log follows when it starts again", async () => {
    await workspace("crash");
    const store = s.ctx.repos;
    const real = store.removeFromHistory.bind(store);
    // The process dies right after main moves: nothing after it runs
    store.removeFromHistory = async (ws, input) => real(ws, { ...input, moved: async () => { throw new Error("killed"); } });
    const r = await remove("crash", ["private"]);
    store.removeFromHistory = real;
    // It finished what follows by itself, at once
    expect(r.data.status).toBe("done");
    const rows = s.ctx.db.query("SELECT commit_id FROM changes WHERE workspace = 'crash'").all() as Array<{ commit_id: string }>;
    const commits = new Set((await log("crash")).map((x) => x.commit));
    for (const row of rows) expect(commits.has(row.commit_id)).toBe(true);
  });

  test("before main moved: nothing changed, and it says why", async () => {
    await workspace("early");
    const before = await head("early");
    const store = s.ctx.repos;
    const real = store.removeFromHistory.bind(store);
    store.removeFromHistory = async (ws, input) => real(ws, { ...input, ready: async () => { throw new Error("the database is gone"); } });
    const r = await remove("early", ["private"]);
    store.removeFromHistory = real;
    expect(r.data).toMatchObject({ status: "failed", error: "the database is gone" });
    expect(await head("early")).toBe(before);
    expect(s.ctx.db.query("SELECT COUNT(*) AS n FROM history_map WHERE workspace_id = ?").get(s.ctx.workspaces.get("early")!.id)).toEqual({ n: 0 });
    expect((await put("early", "notes.md", "goes on\n")).status).toBe(201);
    expect((await remove("early", ["private"])).data.status).toBe("done");
  });

  test("restarted while it ran: finished from where it was", async () => {
    await workspace("restart");
    const id = s.ctx.workspaces.get("restart")!.id;
    expect((await remove("restart", ["private"])).data.status).toBe("done");
    // As if the server had stopped right after main moved: the row still running, the change log as before
    s.ctx.db.query("UPDATE history_removals SET status = 'running' WHERE workspace_id = ?").run(id);
    s.restart();
    for (let i = 0; i < 200 && (s.ctx.db.query("SELECT status FROM history_removals WHERE workspace_id = ?").get(id) as { status: string }).status !== "done"; i++) await Bun.sleep(20);
    expect((await s.call(s.adminToken, "GET", `${removals}/restart/history/removals`)).data.removals[0].status).toBe("done");
    expect((await put("restart", "notes.md", "after a restart\n")).status).toBe(201);
  });
});

describe("the history itself, as Git has it", () => {
  const dir = tempDir("fontego-rewrite-");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const marker = () => ({ author: { name: "Admin", email: "admin@example.org" }, message: "Remove them" });
  const removing = (store: GitDiskStore, ws: string, paths: string[], seen: { ready?: HistoryRewrite } = {}) =>
    store.removeFromHistory(ws, { paths, copy: join(dir, `${ws}-${Date.now()}.bundle`), marker, ready: (r) => void (seen.ready = r), moved: () => {} });

  /** A repository with merges and names that need quoting, pushed into the store as an import would bring it */
  async function imported(store: GitDiskStore, ws: string) {
    const work = join(dir, `${ws}-work`);
    const { git: g } = makeGitRepo(work, [
      { message: "start", files: { "a.md": "a\n", "dir with space/ñ \"q\".txt": "quoted\n" } },
      { message: "secret", files: { "keys/id.pem": "-----KEY-----\n" } },
    ]);
    g("checkout", "-q", "-b", "side");
    const write = (path: string, text: string) => Bun.write(join(work, path), text);
    await write("b.md", "b on the side\n");
    await write("keys/id.pem", "-----OTHER KEY-----\n");
    g("add", "-A");
    g("commit", "-q", "-m", "side: b and a key");
    g("checkout", "-q", "main");
    await write("a.md", "a\nmore a\n");
    g("add", "-A");
    g("commit", "-q", "-m", "main: more a");
    g("merge", "-q", "--no-ff", "-X", "theirs", "-m", "merge side", "side");
    await write("dir with space/ñ \"q\".txt", "quoted, changed\n");
    g("add", "-A");
    g("commit", "-q", "-m", "change the quoted one");
    await store.create(ws);
    g("push", "-q", join(dir, `${ws}.git`), "main");
    return { head: g("rev-parse", "HEAD"), git: g };
  }

  test("merges keep their shape, quoted names go and stay, and the check only lets the asked paths differ", async () => {
    const store = new GitDiskStore(dir);
    const { head } = await imported(store, "merges");
    expect(await store.head("merges")).toBe(head);
    const seen: { ready?: HistoryRewrite } = {};
    const out = await removing(store, "merges", ["keys"], seen);
    const now = (await store.head("merges"))!;
    const gitDir = join(dir, "merges.git");
    expect((await gitText(["rev-list", "--count", "--all", "--", "keys"], { gitDir })).trim()).toBe("0");
    // The merge is still a merge, of the main line and the side's commit, which kept b.md
    const merges = (await gitText(["rev-list", "--merges", now], { gitDir })).trim().split("\n").filter(Boolean);
    expect(merges.length).toBe(1);
    expect((await gitText(["show", "-s", "--format=%s", merges[0]!], { gitDir })).trim()).toBe("merge side");
    // "secret" only added the key: it went, and the commit after it sits on "start"
    const subjects = (await gitText(["log", "--format=%s", now], { gitDir })).trim().split("\n");
    expect(subjects).toEqual(["Remove them", "change the quoted one", "merge side", "main: more a", "side: b and a key", "start"]);
    expect(out.rewrite.dropped).toBe(1);
    expect(out.rewrite.files).toEqual(["keys/id.pem"]);
    expect(out.rewrite.versions).toBe(2);
    // Every file but the key, as it was, the quoted one too
    const tree = (await gitText(["ls-tree", "-r", "--name-only", "-z", now], { gitDir })).split("\0").filter(Boolean).sort();
    expect(tree).toEqual(["a.md", "b.md", "dir with space/ñ \"q\".txt"]);
    expect(seen.ready!.map.length).toBe(5);
  });

  test("a quoted name taken out", async () => {
    const store = new GitDiskStore(dir);
    await imported(store, "quoted");
    const out = await removing(store, "quoted", ["dir with space/ñ \"q\".txt"]);
    expect(out.rewrite.files).toEqual(["dir with space/ñ \"q\".txt"]);
    expect(out.rewrite.versions).toBe(2);
    const gitDir = join(dir, "quoted.git");
    expect((await gitText(["ls-tree", "-r", "--name-only", (await store.head("quoted"))!], { gitDir })).trim().split("\n").sort()).toEqual(["a.md", "b.md", "keys/id.pem"]);
  });

  test("without room for the copy and the new pack, nothing is done", async () => {
    const store = new GitDiskStore(dir, { freeBytes: async () => 1024 });
    const { head } = await imported(store, "full");
    const e = await removing(store, "full", ["keys"]).catch((x) => x);
    expect(e).toBeInstanceOf(NoRoomError);
    expect(await store.head("full")).toBe(head);
    expect(readdirSync(dir).some((f) => f.startsWith("full-") && f.endsWith(".bundle"))).toBe(false);
  });

  test("nothing of the paths, or nothing left: refused before the copy", async () => {
    const store = new GitDiskStore(dir);
    await imported(store, "refused");
    expect((await store.removalPlan("refused", ["nowhere"]))!.files).toEqual([]);
    await expect(removing(store, "refused", ["nowhere"])).rejects.toThrow("Nothing of nowhere");
    // A merge stays even when everything it brought goes, so a history that takes everything out is a straight one
    const { git: g } = makeGitRepo(join(dir, "straight-work"), [{ message: "one", files: { "x.md": "x\n" } }, { message: "two", files: { "y.md": "y\n" } }]);
    await store.create("straight");
    g("push", "-q", join(dir, "straight.git"), "main");
    await expect(removing(store, "straight", ["x.md", "y.md"])).rejects.toThrow("without a commit");
  });
});
