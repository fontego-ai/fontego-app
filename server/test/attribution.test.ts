// Who wrote each commit stays exact even when the change log fails after Git took the write: the commit carries the
// ids of the person and of their credential, so its row comes back from it, never from a label two tokens can share.
// An import with history is one action of the importer; the commits it brings keep their authors and count for nobody.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Credential } from "@fontego/core";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { recoverChanges } from "../src/files/write.ts";
import { createWorkspace, sourceFrom } from "../src/workspaces/import.ts";
import { makeGitRepo, startTestServer, tempDir, type TestServer } from "./helpers.ts";

let s: TestServer;
let bea: { id: number };
/** Two tokens of Bea's with the same name: the trailers people read can't tell them apart. */
let first: { id: number; token: string };
let second: { id: number; token: string };
let src: string;

beforeAll(async () => {
  s = startTestServer();
  src = tempDir("fontego-attribution-src-");
  bea = s.ctx.users.create("bea@example.org", "Bea");
  first = s.ctx.tokens.issue(bea.id, { name: "ci", all: true, access: "write" }, bea.id);
  second = s.ctx.tokens.issue(bea.id, { name: "ci", all: true, access: "write" }, bea.id);
});
afterAll(() => {
  s.stop();
  rmSync(src, { recursive: true, force: true });
});

/** The change log takes no rows while this holds: the commit goes in, its row doesn't. */
const breakLog = () => s.ctx.db.run("CREATE TEMP TRIGGER IF NOT EXISTS no_changes BEFORE INSERT ON changes BEGIN SELECT RAISE(FAIL, 'disk I/O error'); END");
const mendLog = () => s.ctx.db.run("DROP TRIGGER IF EXISTS temp.no_changes");
const logged = (ws: string) =>
  s.ctx.db.query(`SELECT commit_id AS "commit", user_id AS "user", token_id AS token, session_id AS "session" FROM changes WHERE workspace = ? ORDER BY id`).all(ws);

async function workspace(slug: string) {
  expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug })).status).toBe(201);
  expect((await s.call(s.adminToken, "PUT", `/v1/workspaces/${slug}/members/bea@example.org`, { role: "editor" })).status).toBe(200);
}
const put = (token: string, ws: string, path: string, content: string) => s.call(token, "PUT", `/v1/workspaces/${ws}/files/${path}`, { content });

describe("a change whose row fails after the commit", () => {
  test("is answered as written; after a restart, the same request again leaves one change, logged for the first token", async () => {
    await workspace("notes");
    breakLog();
    const w = await put(first.token, "notes", "plan.md", "plan\n");
    expect(w.status).toBe(201);
    expect(w.data).toMatchObject({ status: "committed", commit: expect.any(String), changes: [{ status: "put", path: "plan.md" }] });
    expect(logged("notes")).toEqual([]);
    const commit = (await s.call(s.adminToken, "GET", "/v1/workspaces/notes/history")).data.commits[0];
    expect(commit.trailers).toMatchObject({ Token: "ci", "User-Id": String(bea.id), "Token-Id": String(first.id) });

    s.restart(); // the trigger lived in the old connection
    const again = await put(second.token, "notes", "plan.md", "plan\n");
    expect(again.status).toBe(200);
    expect(again.data.status).toBe("unchanged");
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/notes/history")).data.commits).toHaveLength(1);
    expect(logged("notes")).toEqual([{ commit: w.data.commit, user: bea.id, token: first.id, session: null }]);
    const [entry] = (await s.call(s.adminToken, "GET", "/v1/admin/audit/changes?workspace=notes")).data.changes;
    expect(entry).toMatchObject({ commit: w.data.commit, user: "bea@example.org", credential: "token ci", client: "api", files: 1 });
  });

  test("without a restart, the next write logs it first, in order; while the log can't take it, nothing is written", async () => {
    await workspace("drafts");
    breakLog();
    const a = await put(first.token, "drafts", "a.md", "a\n");
    expect(a.status).toBe(201);
    // Still broken: the next write would log ahead of the missing row, so it waits.
    const blocked = await put(second.token, "drafts", "b.md", "b\n");
    expect(blocked.status).toBe(503);
    expect(blocked.data.error.code).toBe("change_log_unavailable");
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/drafts")).data.head).toBe(a.data.commit);

    mendLog();
    const b = await put(second.token, "drafts", "b.md", "b\n");
    expect(b.status).toBe(201);
    expect(logged("drafts")).toEqual([
      { commit: a.data.commit, user: bea.id, token: first.id, session: null },
      { commit: b.data.commit, user: bea.id, token: second.id, session: null },
    ]);
  });

  test("a browser session is logged as that session", async () => {
    const { session, cookie } = s.ctx.sessions.openWeb(bea.id, "Firefox on Linux");
    const w = await put(first.token, "drafts", "c.md", "c\n"); // something to compare with
    breakLog();
    const res = await fetch(`${s.url}/v1/workspaces/drafts/files/d.md`, {
      method: "PUT",
      headers: { cookie: `fontego_session=${cookie}`, "x-requested-with": "fontego-web", "content-type": "application/json" },
      body: JSON.stringify({ content: "d\n" }),
    });
    expect(res.status).toBe(201);
    const d = (await res.json()) as { commit: string };
    mendLog();
    expect(await recoverChanges(s.ctx, "drafts")).toBe(1);
    expect(logged("drafts").slice(-2)).toEqual([
      { commit: w.data.commit, user: bea.id, token: first.id, session: null },
      { commit: d.commit, user: bea.id, token: null, session: session.id },
    ]);
  });
});

describe("an import with history", () => {
  test("is one change of the importer, at the head; the commits it brings keep their authors and count for nobody", async () => {
    // A history that even says, in its own trailers, that someone here wrote it.
    const { head } = makeGitRepo(join(src, "repo"), [
      { message: "One", files: { "a.md": "1\n" } },
      { message: "Two", files: { "b.md": "2\n" } },
      { message: `Three\n\nUser-Id: ${bea.id}\nToken-Id: ${first.id}`, files: { "a.md": "3\n" } },
    ]);
    const admin = s.ctx.users.byEmail("admin@example.org")!;
    const t = s.ctx.tokens.issue(admin.id, { name: "importer", all: true, access: "write" }, admin.id);
    const by: Credential = { type: "token", id: t.id, label: "importer", expiresAt: t.expiresAt, scope: t.scope };
    const { imported } = await createWorkspace(s.ctx, "imported", {}, sourceFrom({ git: join(src, "repo") }), { user: { id: admin.id, name: admin.name, email: admin.email }, by, client: "api", agent: null });
    expect(imported).toMatchObject({ commits: 3, head, history: true });
    expect(logged("imported")).toEqual([{ commit: head, user: admin.id, token: t.id, session: null }]);
    const history = (await s.call(s.adminToken, "GET", "/v1/workspaces/imported/history")).data.commits;
    expect(history.map((c: any) => c.author.email)).toEqual(["bea@example.org", "bea@example.org", "bea@example.org"]);

    // A write whose row fails is rebuilt; the walk ends at the import, so none of its commits is counted.
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/imported/members/bea@example.org", { role: "editor" })).status).toBe(200);
    breakLog();
    const w = await put(second.token, "imported", "c.md", "c\n");
    expect(w.status).toBe(201);
    mendLog();
    expect(await recoverChanges(s.ctx, "imported")).toBe(1);
    expect(logged("imported")).toEqual([
      { commit: head, user: admin.id, token: t.id, session: null },
      { commit: w.data.commit, user: bea.id, token: second.id, session: null },
    ]);
  });
});
