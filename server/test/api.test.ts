import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { blobHash } from "@fontego/core";
import { startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string; id: number };
let bea: { token: string; id: number };
let carl: { token: string; id: number };

beforeAll(() => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  bea = s.person("bea@example.org", "Bea");
  carl = s.person("carl@example.org", "Carl");
});
afterAll(() => s.stop());

const h = (t: string) => blobHash(new TextEncoder().encode(t));

describe("API", () => {
  test("health and index need no token; everything else does", async () => {
    expect((await fetch(`${s.url}/v1/health`)).status).toBe(200);
    expect((await fetch(`${s.url}/v1`)).status).toBe(200);
    const r = await fetch(`${s.url}/v1/me`);
    expect(r.status).toBe(401);
    const body = (await r.json()) as any;
    expect(body.error.hint).toContain("fontego login");
    expect(body.error.hint).toContain("Bearer");
    expect((await s.call("fontego_wrong", "GET", "/v1/me")).status).toBe(401);
  });

  test("me: who you are, and with which session or token", async () => {
    const me = await s.call(ana.token, "GET", "/v1/me");
    expect(me.status).toBe(200);
    expect(me.data).toEqual({
      user: { id: ana.id, email: "ana@example.org", name: "Ana", isAdmin: false, photoUrl: null },
      credential: { type: "session", id: expect.any(Number), kind: "cli", label: "test-machine", expiresAt: expect.any(String) },
    });
    const token = await s.call(s.token(ana.id, { name: "CI", access: "read" }), "GET", "/v1/me");
    expect(token.data.credential).toEqual({ type: "token", id: expect.any(Number), label: "CI", expiresAt: expect.any(String), scope: { workspaces: "all", access: "read" } });
  });

  test("only a server admin creates workspaces; the creator becomes its admin", async () => {
    expect((await s.call(ana.token, "POST", "/v1/workspaces", { slug: "team" })).status).toBe(403);
    const r = await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "team", name: "Team", category: "clients" });
    expect(r.status).toBe(201);
    expect(r.data.role).toBe("admin");
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "Bad Slug" })).status).toBe(400);
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "team" })).status).toBe(409);
  });

  test("access is per workspace: non-members don't even see it", async () => {
    expect((await s.call(ana.token, "GET", "/v1/workspaces/team")).status).toBe(404);
    expect((await s.call(ana.token, "GET", "/v1/workspaces")).data.workspaces).toEqual([]);
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/ana@example.org", { role: "editor" })).status).toBe(200);
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/bea@example.org", { role: "reader" })).status).toBe(200);
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/bea@example.org", { role: "owner" })).status).toBe(400);
    const list = await s.call(ana.token, "GET", "/v1/workspaces?category=clients");
    expect(list.data).toEqual({
      workspaces: [
        { slug: "team", name: "Team", description: "", category: "clients", createdAt: expect.any(String), head: null, role: "editor", updatedAt: null, updatedBy: null, lastChange: null, icon: null, tags: [], instructions: [] },
      ],
    });
    expect((await s.call(ana.token, "PUT", "/v1/workspaces/team/members/carl@example.org", { role: "reader" })).status).toBe(403);
  });

  let first = "";
  test("an editor writes; a reader can't", async () => {
    const r = await s.call(ana.token, "POST", "/v1/workspaces/team/changes", {
      baseCommit: null,
      message: "Kickoff",
      client: "test",
      ops: [
        { op: "put", path: "notes/kickoff.md", content: "# Kickoff\nBudget agreed.\n", baseHash: null },
        { op: "put", path: "README.md", content: "Team space\n", baseHash: null },
      ],
    });
    expect(r.status).toBe(201);
    expect(r.data).toEqual({
      status: "committed",
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
      parent: null,
      changes: [
        { status: "put", path: "notes/kickoff.md", hash: h("# Kickoff\nBudget agreed.\n") },
        { status: "put", path: "README.md", hash: h("Team space\n") },
      ],
    });
    first = r.data.commit;
    // The same file again changes nothing: 200, and the head as it was.
    const same = await s.call(ana.token, "POST", "/v1/workspaces/team/changes", {
      baseCommit: first,
      ops: [{ op: "put", path: "README.md", content: "Team space\n", baseHash: h("Team space\n") }],
    });
    expect(same.status).toBe(200);
    expect(same.data).toEqual({ status: "unchanged", commit: first, parent: first, changes: [] });
    const denied = await s.call(bea.token, "POST", "/v1/workspaces/team/changes", {
      baseCommit: null,
      ops: [{ op: "put", path: "x.md", content: "x", baseHash: null }],
    });
    expect(denied.status).toBe(403);
    expect(denied.data.error.hint).toContain("editor");
  });

  test("readers explore: tree, files, history, search", async () => {
    const tree = await s.call(bea.token, "GET", "/v1/workspaces/team/tree");
    expect(tree.data.entries.map((e: any) => e.path).sort()).toEqual(["README.md", "notes"]);
    const deep = await s.call(bea.token, "GET", "/v1/workspaces/team/tree?recursive=1");
    expect(deep.data.entries.length).toBe(2);
    const file = await s.call(bea.token, "GET", "/v1/workspaces/team/files/notes/kickoff.md");
    expect(file.data).toBe("# Kickoff\nBudget agreed.\n");
    expect(file.res.headers.get("x-blob-hash")).toBe(h("# Kickoff\nBudget agreed.\n"));
    const meta = await s.call(bea.token, "GET", "/v1/workspaces/team/files/notes/kickoff.md?meta=1");
    expect(meta.data).toMatchObject({ path: "notes/kickoff.md", text: true });
    expect((await s.call(bea.token, "GET", "/v1/workspaces/team/files/../etc/passwd")).status).toBeGreaterThanOrEqual(400);
    const hist = await s.call(bea.token, "GET", "/v1/workspaces/team/history");
    expect(hist.data.commits[0].author.email).toBe("ana@example.org");
    expect(hist.data.commits[0].trailers.Client).toBe("test");
    const found = await s.call(bea.token, "GET", "/v1/workspaces/team/search?q=budget");
    expect(found.data.hits).toEqual([{ path: "notes/kickoff.md", line: 2, text: "Budget agreed." }]);
  });

  test("sync returns what changed since a commit", async () => {
    const full = await s.call(bea.token, "GET", "/v1/workspaces/team/sync");
    expect(full.data).toEqual({
      head: first,
      since: null,
      reset: true,
      changes: [
        { status: "put", path: "README.md", hash: h("Team space\n"), mode: "100644" },
        { status: "put", path: "notes/kickoff.md", hash: h("# Kickoff\nBudget agreed.\n"), mode: "100644" },
      ],
    });
    await s.call(ana.token, "POST", "/v1/workspaces/team/changes", {
      baseCommit: first,
      ops: [{ op: "delete", path: "README.md", baseHash: h("Team space\n") }],
    });
    const since = await s.call(bea.token, "GET", `/v1/workspaces/team/sync?since=${first}`);
    expect(since.data.reset).toBe(false);
    expect(since.data.changes).toEqual([{ status: "delete", path: "README.md" }]);
    const unknown = await s.call(bea.token, "GET", "/v1/workspaces/team/sync?since=deadbeef");
    expect(unknown.data.reset).toBe(true);
  });

  test("conflicts come back as 409 with what to do", async () => {
    const r = await s.call(ana.token, "POST", "/v1/workspaces/team/changes", {
      baseCommit: first,
      ops: [{ op: "put", path: "notes/kickoff.md", content: "different", baseHash: null }],
    });
    expect(r.status).toBe(409);
    expect(r.data.error.code).toBe("conflict");
    expect(r.data.error.details.conflicts[0].path).toBe("notes/kickoff.md");
  });

  test("live events tell readers about new commits", async () => {
    const res = await fetch(`${s.url}/v1/workspaces/team/events`, { headers: { authorization: `Bearer ${bea.token}` } });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const until = async (needle: string) => {
      while (!buf.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error("stream closed");
        buf += dec.decode(value);
      }
    };
    await until("event: ready");
    await s.call(ana.token, "POST", "/v1/workspaces/team/changes", {
      baseCommit: null,
      client: "fontego",
      ops: [{ op: "put", path: "notes/live.md", content: "now", baseHash: null }],
    });
    await until("event: commit");
    const data = JSON.parse(buf.split("event: commit\ndata: ")[1]!.split("\n")[0]!);
    expect(data).toMatchObject({ workspace: "team", client: "fontego", changes: [{ status: "put", path: "notes/live.md" }] });
    expect(data.author.email).toBe("ana@example.org");
    await reader.cancel();
    expect((await fetch(`${s.url}/v1/workspaces/team/events`, { headers: { authorization: `Bearer ${carl.token}` } })).status).toBe(404);
  });

  test("admins manage people and tokens through the API too", async () => {
    expect((await s.call(ana.token, "GET", "/v1/admin/users")).status).toBe(403);
    const u = await s.call(s.adminToken, "POST", "/v1/admin/users", { email: "dan@example.org", name: "Dan" });
    expect(u.status).toBe(201);
    const t = await s.call(s.adminToken, "POST", "/v1/admin/users/dan@example.org/tokens", { name: "Dan's CI", all: true });
    expect(t.status).toBe(201);
    const me = await s.call(t.data.token, "GET", "/v1/me");
    expect(me.data.credential).toMatchObject({ type: "token", label: "Dan's CI", scope: { workspaces: "all", access: "read" } });
  });

  test("the agent a client says it runs under goes in the log and in the commit", async () => {
    const res = await fetch(`${s.url}/v1/workspaces/team/changes`, {
      method: "POST",
      headers: { authorization: `Bearer ${ana.token}`, "content-type": "application/json", "fontego-agent": "claude-code" },
      body: JSON.stringify({ baseCommit: null, ops: [{ op: "put", path: "notes/agent.md", content: "by an agent", baseHash: null }] }),
    });
    expect(res.status).toBe(201);
    const commit = (await s.call(ana.token, "GET", "/v1/workspaces/team/history?path=notes/agent.md")).data.commits[0];
    expect(commit.trailers).toMatchObject({ Agent: "claude-code", Session: "cli test-machine" });
    const logged = s.ctx.db.query("SELECT agent FROM access_log WHERE route = 'workspaces/{workspace}/changes' ORDER BY id DESC LIMIT 1").get() as { agent: string };
    expect(logged.agent).toBe("claude-code");
    // Anything that isn't a short label is ignored, not stored.
    await fetch(`${s.url}/v1/me`, { headers: { authorization: `Bearer ${ana.token}`, "fontego-agent": "<script>" } });
    expect((s.ctx.db.query("SELECT agent FROM access_log WHERE route = 'me' ORDER BY id DESC LIMIT 1").get() as { agent: string | null }).agent).toBeNull();
  });

  test("every call is in the access log", async () => {
    const rows = s.ctx.db.query("SELECT COUNT(*) AS n FROM access_log WHERE workspace = 'team'").get() as { n: number };
    expect(rows.n).toBeGreaterThan(5);
    const changes = s.ctx.db.query("SELECT COUNT(*) AS n FROM changes WHERE workspace = 'team'").get() as { n: number };
    expect(changes.n).toBe(4);
  });
});

describe("a workspace always keeps an admin", () => {
  // The server admin made "keep", so they are its admin; Ana is made its admin and the server admin leaves
  const lastAdmin = (r: { status: number; data: any }) => {
    expect(r.status).toBe(409);
    expect(r.data.error).toMatchObject({ code: "last_admin", message: "ana@example.org is the only admin of keep." });
    expect(r.data.error.hint).toContain("fontego members set keep EMAIL admin");
    expect(r.data.error.hint).toContain("fontego admin workspaces archive keep");
  };
  const roles = async () => Object.fromEntries((await s.call(s.adminToken, "GET", "/v1/workspaces/keep/members")).data.members.map((m: any) => [m.email, m.role]));

  test("the only admin can't be given a lower role nor taken out, by themselves or by a server admin", async () => {
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "keep" })).status).toBe(201);
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/keep/members/ana@example.org", { role: "admin" })).status).toBe(200);
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/keep/members/bea@example.org", { role: "editor" })).status).toBe(200);
    // With two admins, one of them may go
    expect((await s.call(ana.token, "DELETE", "/v1/workspaces/keep/members/admin@example.org")).status).toBe(200);
    expect(await roles()).toEqual({ "ana@example.org": "admin", "bea@example.org": "editor" });

    lastAdmin(await s.call(ana.token, "PUT", `/v1/workspaces/keep/members/${ana.id}`, { role: "editor" }));
    lastAdmin(await s.call(ana.token, "DELETE", `/v1/workspaces/keep/members/${ana.id}`));
    // A server admin who isn't a member manages it, under the same rule
    lastAdmin(await s.call(s.adminToken, "PUT", "/v1/workspaces/keep/members/ana@example.org", { role: "reader" }));
    lastAdmin(await s.call(s.adminToken, "DELETE", "/v1/workspaces/keep/members/ana@example.org"));
    expect(await roles()).toEqual({ "ana@example.org": "admin", "bea@example.org": "editor" });
    // Saying again that she is admin changes nothing, and is fine
    expect((await s.call(ana.token, "PUT", `/v1/workspaces/keep/members/${ana.id}`, { role: "admin" })).status).toBe(200);
  });

  test("once someone else is an admin, the first one can step down or leave", async () => {
    expect((await s.call(ana.token, "PUT", "/v1/workspaces/keep/members/bea@example.org", { role: "admin" })).status).toBe(200);
    expect((await s.call(ana.token, "PUT", `/v1/workspaces/keep/members/${ana.id}`, { role: "reader" })).status).toBe(200);
    expect(await roles()).toEqual({ "ana@example.org": "reader", "bea@example.org": "admin" });
    expect((await s.call(bea.token, "PUT", `/v1/workspaces/keep/members/${ana.id}`, { role: "admin" })).status).toBe(200);
  });

  test("an admin whose account is disabled doesn't count: they can go, and don't make another one removable", async () => {
    s.ctx.users.setDisabled(bea.id, true);
    try {
      // Bea can't sign in: Ana is the only admin who can, so she stays
      lastAdmin(await s.call(ana.token, "DELETE", `/v1/workspaces/keep/members/${ana.id}`));
      expect((await s.call(ana.token, "DELETE", `/v1/workspaces/keep/members/${bea.id}`)).status).toBe(200);
      expect(await roles()).toEqual({ "ana@example.org": "admin" });
    } finally {
      s.ctx.users.setDisabled(bea.id, false);
    }
  });
});
