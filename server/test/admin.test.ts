// What only server admins do: remove people, make them admins or not, send them a reset link; see and close everyone's
// sessions and tokens; see every workspace and the activity.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "./helpers.ts";

const GOOD = "correct horse battery staple";
let s: TestServer;
let ana: { token: string; id: number };

async function withPassword(email: string): Promise<string> {
  const link = (await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email })).data.delivery.link;
  const res = await fetch(`${s.url}/v1/links/${/#\/link\/(\S+)/.exec(link)![1]}`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0" },
    body: JSON.stringify({ password: GOOD }),
  });
  return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "team", name: "Team" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/ana@example.org", { role: "editor" });
});
afterAll(() => s.stop());

describe("server admins", () => {
  test("only server admins reach these", async () => {
    for (const path of ["/v1/admin/sessions", "/v1/admin/tokens", "/v1/admin/workspaces", "/v1/admin/audit", "/v1/admin/audit/changes", "/v1/admin/users"]) {
      expect((await s.call(ana.token, "GET", path)).status).toBe(403);
    }
  });

  test("everyone's sessions, and closing one", async () => {
    const cookie = await withPassword("bea@example.org");
    const list = (await s.call(s.adminToken, "GET", "/v1/admin/sessions?user=bea@example.org")).data.sessions;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ user: { email: "bea@example.org" }, kind: "web", label: "Firefox on Linux" });
    expect((await s.call(s.adminToken, "DELETE", `/v1/admin/sessions/${list[0].id}`)).status).toBe(200);
    expect((await fetch(`${s.url}/v1/me`, { headers: { cookie } })).status).toBe(401);
    expect((await s.call(s.adminToken, "DELETE", `/v1/admin/sessions/${list[0].id}`)).status).toBe(404);
    expect((await s.call(s.adminToken, "GET", "/v1/admin/sessions?user=nobody@example.org")).status).toBe(404);
  });

  test("tokens that still work, and revoking one", async () => {
    const t = (await s.call(s.adminToken, "POST", "/v1/admin/users/ana@example.org/tokens", { name: "ci", all: true, access: "write" })).data;
    const list = (await s.call(s.adminToken, "GET", "/v1/admin/tokens?user=ana@example.org")).data.tokens;
    expect(list.find((x: any) => x.id === t.id)).toMatchObject({
      name: "ci",
      user: { email: "ana@example.org" },
      scope: { workspaces: "all", access: "write" },
      createdBy: { email: "admin@example.org" },
      expiresAt: t.expiresAt,
    });
    expect((await s.call(s.adminToken, "DELETE", `/v1/admin/tokens/${t.id}`)).status).toBe(200);
    expect((await s.call(t.token, "GET", "/v1/me")).status).toBe(401);
    expect((await s.call(s.adminToken, "GET", "/v1/admin/tokens?user=ana@example.org")).data.tokens.some((x: any) => x.id === t.id)).toBe(false);
  });

  test("making someone an admin and back; the server keeps at least one", async () => {
    expect((await s.call(s.adminToken, "PUT", "/v1/admin/users/ana@example.org/admin")).data.isAdmin).toBe(true);
    expect((await s.call(ana.token, "GET", "/v1/admin/users")).status).toBe(200);
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/users/ana@example.org/admin")).data.isAdmin).toBe(false);
    expect((await s.call(ana.token, "GET", "/v1/admin/users")).status).toBe(403);
    const last = await s.call(s.adminToken, "DELETE", "/v1/admin/users/admin@example.org/admin");
    expect([last.status, last.data.error.code]).toEqual([409, "last_admin"]);
  });

  test("a reset link for someone: mailed, or held for the admin without mail", async () => {
    const r = await s.call(s.adminToken, "POST", "/v1/admin/users/bea@example.org/password-reset");
    expect(r.status).toBe(201);
    expect(r.data.delivery).toMatchObject({ status: "held" });
    const info = await fetch(`${s.url}/v1/links/${/#\/link\/(\S+)/.exec(r.data.delivery.link)![1]}`).then((x) => x.json());
    expect(info).toMatchObject({ purpose: "reset", email: "bea@example.org" });
  });

  test("removing an account needs a yes; its history stays", async () => {
    const cai = s.person("cai@example.org", "Cai");
    await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/cai@example.org", { role: "editor" });
    await s.call(cai.token, "POST", "/v1/workspaces/team/changes", { baseCommit: null, ops: [{ op: "put", path: "cai.md", content: "hi", baseHash: null }] });

    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/users/cai@example.org", {})).status).toBe(400);
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/users/cai@example.org", { confirm: true })).data).toEqual({ removed: "cai@example.org" });
    expect((await s.call(cai.token, "GET", "/v1/me")).status).toBe(401);
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/team/members")).data.members.some((m: any) => m.email === "cai@example.org")).toBe(false);
    const history = (await s.call(s.adminToken, "GET", "/v1/workspaces/team/history?path=cai.md")).data.commits;
    expect(history[0].author.email).toBe("cai@example.org");
    const self = await s.call(s.adminToken, "DELETE", "/v1/admin/users/admin@example.org", { confirm: true });
    expect([self.status, self.data.error.code]).toEqual([409, "self"]);
  });

  test("every workspace, with its members", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "solo" });
    const ws = (await s.call(s.adminToken, "GET", "/v1/admin/workspaces")).data.workspaces;
    expect(ws.map((w: any) => [w.slug, w.members])).toEqual([
      ["solo", 1],
      ["team", 2],
    ]);
  });

  test("archiving: out of every list, read-only for everyone, and back as it was", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "old" });
    await s.call(s.adminToken, "PUT", "/v1/workspaces/old/members/ana@example.org", { role: "editor" });
    const put = (path: string) => s.call(ana.token, "POST", "/v1/workspaces/old/changes", { baseCommit: null, ops: [{ op: "put", path, content: "x", baseHash: null }] });
    expect((await put("before.md")).status).toBe(201);

    expect((await s.call(ana.token, "PUT", "/v1/admin/workspaces/old/archived")).status).toBe(403);
    const archived = await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/old/archived");
    expect(archived.data.archivedAt).toBeString();
    const slugs = async (token: string) => (await s.call(token, "GET", "/v1/workspaces")).data.workspaces.map((w: any) => w.slug);
    expect(await slugs(ana.token)).not.toContain("old");
    expect(await slugs(s.adminToken)).not.toContain("old");
    const all = (await s.call(s.adminToken, "GET", "/v1/admin/workspaces")).data.workspaces;
    expect(all.find((w: any) => w.slug === "old").archivedAt).toBe(archived.data.archivedAt);

    // Read, yes; change, no: not the files, not the description, not the members.
    expect((await s.call(ana.token, "GET", "/v1/workspaces/old/files/before.md")).status).toBe(200);
    const refused = await put("after.md");
    expect([refused.status, refused.data.error.code]).toEqual([409, "archived"]);
    expect(refused.data.error.hint).toContain("fontego admin workspaces unarchive old");
    expect((await s.call(s.adminToken, "PATCH", "/v1/workspaces/old", { name: "Old" })).status).toBe(409);
    expect((await s.call(s.adminToken, "DELETE", "/v1/workspaces/old/members/ana@example.org")).status).toBe(409);
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "old" })).data.error.hint).toContain("unarchive");

    const back = await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/old/archived");
    expect(back.data.archivedAt).toBeUndefined();
    expect(await slugs(ana.token)).toContain("old");
    expect((await put("after.md")).status).toBe(201);
  });

  test("deleting: only an archived workspace, only with its id typed again, and for good", async () => {
    const del = (confirm?: string) => s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/old", confirm === undefined ? {} : { confirm });
    expect((await del("old")).data.error.code).toBe("not_archived");
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/old/archived");
    expect((await s.call(ana.token, "DELETE", "/v1/admin/workspaces/old", { confirm: "old" })).status).toBe(403);
    expect((await del()).data.error).toMatchObject({ code: "confirm", hint: "fontego admin workspaces delete old --confirm old" });
    expect((await del("Old")).status).toBe(400);
    expect((await del("old")).data).toEqual({ deleted: "old" });
    expect(await s.ctx.repos.exists("old")).toBe(false);
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/old")).status).toBe(404);
    expect((await s.call(s.adminToken, "GET", "/v1/admin/workspaces")).data.workspaces.some((w: any) => w.slug === "old")).toBe(false);
    // The name is free again, for a new, empty workspace.
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "old" })).data.head).toBeNull();
  });

  test("the activity: who called what, how they had signed in, from which agent", async () => {
    await fetch(`${s.url}/v1/workspaces/team/tree`, { headers: { authorization: `Bearer ${ana.token}`, "fontego-agent": "claude-code" } });
    const mine = (await s.call(s.adminToken, "GET", "/v1/admin/audit?user=ana@example.org&workspace=team&limit=5")).data.entries;
    expect(mine[0]).toMatchObject({ user: "ana@example.org", credential: "cli test-machine", agent: "claude-code", method: "GET", route: "workspaces/{workspace}/tree", status: 200 });
    const changes = (await s.call(s.adminToken, "GET", "/v1/admin/audit/changes?workspace=team")).data.changes;
    expect(changes[0]).toMatchObject({ workspace: "team", files: 1 });
    expect(changes[0].user).toBeNull(); // Cai's account is gone; the commit itself still names Cai
    const since = (await s.call(s.adminToken, "GET", `/v1/admin/audit?since=${new Date(Date.now() + 60_000).toISOString()}`)).data.entries;
    expect(since).toEqual([]);
  });
});
