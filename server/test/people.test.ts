// People and your own account: who sees whom (a server admin, a member of each role, someone who shares nothing, an
// invited account and a disabled one; and a token or a connected app, which see only the people of their workspaces),
// the last activity kept without reading the whole log, your name and your sessions, and a server admin changing
// someone's name and email.

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { renderOutput } from "@fontego/core";
import { Users } from "../src/accounts/users.ts";
import { openDatabase } from "../src/db/database.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { mcpResource } from "../src/mcp/resource.ts";
import { OPERATIONS } from "../src/operations.ts";
import { browserSession, openStream, signedIn, startTestServer, tempDir, type TestServer } from "./helpers.ts";

const GOOD = "correct horse battery staple";
const linkToken = (text: string) => /#\/link\/([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? null;
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0]!;

/** A browser session for someone signed in, as `fontego open` gives one: its cookie */
async function browser(s: TestServer, credential: string): Promise<string> {
  const { res } = await browserSession(s.url, credential);
  expect(res.status).toBe(200);
  return cookieOf(res);
}

/** A call made with a browser's cookie, as the web app makes it */
async function withCookie(s: TestServer, cookie: string, method: string, path: string, body?: unknown) {
  const res = await fetch(s.url + path, {
    method,
    headers: { cookie, "x-requested-with": "fontego-web", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { res, status: res.status, data: (await res.json()) as any };
}

/** Someone who set a password through their invitation: its link from the mail, or held for the admin */
async function withPassword(s: TestServer, email: string, name: string) {
  const invited = await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email, name });
  const link = invited.data.delivery.link ?? s.sent.at(-1)!.text;
  const used = await fetch(`${s.url}/v1/links/${linkToken(link)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: GOOD }) });
  expect(used.status).toBe(200);
  return { id: invited.data.user.id as number, token: signedIn(s.ctx, invited.data.user.id) };
}

const signIn = (s: TestServer, email: string, password = GOOD) =>
  fetch(`${s.url}/v1/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });

describe("who sees whom", () => {
  let s: TestServer;
  let ana: { id: number; token: string };
  let bo: { id: number; token: string };
  let cy: { id: number; token: string };
  let dee: { id: number; token: string };
  let eve: { id: number; token: string };
  let inv: number;

  beforeAll(async () => {
    s = startTestServer();
    ana = s.person("ana@example.org", "Ana");
    bo = s.person("bo@example.org", "Bo");
    cy = s.person("cy@example.org", "Cy");
    dee = s.person("dee@example.org", "Dee");
    eve = s.person("eve@example.org", "Eve");
    inv = (await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "inv@example.org", name: "Inv" })).data.user.id;
    for (const slug of ["alpha", "beta", "gamma"]) expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug, name: slug.toUpperCase() })).status).toBe(201);
    const member = async (ws: string, who: string, role: string) => expect((await s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/members/${who}`, { role })).status).toBe(200);
    await member("alpha", "ana@example.org", "editor");
    await member("alpha", "cy@example.org", "reader");
    await member("alpha", "dee@example.org", "reader");
    await member("alpha", "inv@example.org", "reader");
    await member("beta", "bo@example.org", "admin");
    await member("gamma", "ana@example.org", "reader");
    await member("gamma", "bo@example.org", "reader");
    expect((await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/gamma/archived")).status).toBe(200);
    expect((await s.call(s.adminToken, "POST", "/v1/admin/users/dee@example.org/disable")).status).toBe(200);
  });
  afterAll(() => s.stop());

  const people = async (token: string) => {
    const r = await s.call(token, "GET", "/v1/people");
    expect(r.status).toBe(200);
    return r.data.people as any[];
  };
  const of = (list: any[], email: string) => list.find((p) => p.email === email);

  test("anyone signed in sees every account that isn't disabled, and only the workspaces they share", async () => {
    const list = await people(ana.token);
    expect(list.map((p) => p.email)).toEqual(["admin@example.org", "ana@example.org", "bo@example.org", "cy@example.org", "eve@example.org", "inv@example.org"]);
    for (const p of list) {
      expect(p).not.toHaveProperty("status");
      expect(p).not.toHaveProperty("lastActiveAt");
    }
    expect(of(list, "admin@example.org")).toMatchObject({ isAdmin: true, name: "Admin", workspaces: [{ slug: "alpha", name: "ALPHA", role: "admin" }] });
    // Her own row: her workspaces, not the archived one
    expect(of(list, "ana@example.org").workspaces).toEqual([{ slug: "alpha", name: "ALPHA", role: "editor" }]);
    expect(of(list, "cy@example.org")).toMatchObject({ id: cy.id, isAdmin: false, workspaces: [{ slug: "alpha", role: "reader" }] });
    // Bo is in beta and in the archived gamma with her: neither is shown, nor its name
    expect(of(list, "bo@example.org").workspaces).toEqual([]);
    expect(JSON.stringify(list)).not.toContain("beta");
    expect(JSON.stringify(list)).not.toContain("gamma");
    // An invited account is an account too
    expect(of(list, "inv@example.org").workspaces).toEqual([{ slug: "alpha", name: "ALPHA", role: "reader" }]);
  });

  test("the role in each shared workspace is the other person's, whatever the asker's role", async () => {
    const list = await people(cy.token);
    expect(of(list, "ana@example.org").workspaces).toEqual([{ slug: "alpha", name: "ALPHA", role: "editor" }]);
    expect(of(list, "bo@example.org").workspaces).toEqual([]);
    expect((await people(bo.token)).find((p) => p.email === "bo@example.org").workspaces.map((w: any) => w.slug)).toEqual(["beta"]);
  });

  test("someone who shares nothing sees everyone, and no workspace of anyone", async () => {
    const list = await people(eve.token);
    expect(list.length).toBe(6);
    expect(list.flatMap((p) => p.workspaces)).toEqual([]);
  });

  test("a server admin sees every account, with its status, last activity and all its workspaces, archived ones too", async () => {
    await s.call(ana.token, "GET", "/v1/me");
    const list = await people(s.adminToken);
    expect(list.length).toBe(7);
    expect(of(list, "dee@example.org")).toMatchObject({ status: "disabled", workspaces: [{ slug: "alpha", role: "reader" }] });
    expect(of(list, "inv@example.org")).toMatchObject({ status: "invited", lastActiveAt: null });
    expect(of(list, "eve@example.org").status).toBe("no-password");
    expect(of(list, "ana@example.org").lastActiveAt).toBeString();
    const gamma = of(list, "ana@example.org").workspaces.find((w: any) => w.slug === "gamma");
    expect(gamma.archivedAt).toBeString();
    expect(of(list, "ana@example.org").workspaces.map((w: any) => w.slug)).toEqual(["alpha", "gamma"]);
    // The list of accounts admins manage comes out of the same function
    const users = (await s.call(s.adminToken, "GET", "/v1/admin/users")).data.users as any[];
    expect(users.map((u) => [u.email, u.status, u.lastActiveAt])).toEqual(list.map((p) => [p.email, p.status, p.lastActiveAt]));
    expect((await s.call(ana.token, "GET", "/v1/admin/users")).status).toBe(403);
  });

  test("one person, by id or by email; a disabled account doesn't exist for anyone but a server admin", async () => {
    const byId = await s.call(ana.token, "GET", `/v1/people/${cy.id}`);
    const byEmail = await s.call(ana.token, "GET", "/v1/people/cy@example.org");
    expect(byId.status).toBe(200);
    expect(byId.data).toEqual(byEmail.data);
    expect(byId.data).toEqual({ id: cy.id, email: "cy@example.org", name: "Cy", isAdmin: false, photoUrl: null, workspaces: [{ slug: "alpha", name: "ALPHA", role: "reader" }] });
    expect((await s.call(ana.token, "GET", "/v1/people/CY@example.org")).data.id).toBe(cy.id);

    const disabled = await s.call(ana.token, "GET", `/v1/people/${dee.id}`);
    const nobody = await s.call(ana.token, "GET", "/v1/people/nobody@example.org");
    expect([disabled.status, nobody.status]).toEqual([404, 404]);
    expect(disabled.data.error.code).toBe(nobody.data.error.code);
    expect(disabled.data.error.hint).toContain("fontego people");
    expect((await s.call(ana.token, "GET", "/v1/people/999999")).status).toBe(404);
    expect((await s.call(ana.token, "GET", "/v1/people/somebody")).status).toBe(404);

    const forAdmin = await s.call(s.adminToken, "GET", "/v1/people/dee@example.org");
    expect(forAdmin.data).toMatchObject({ status: "disabled", sessions: [] });
  });

  test("a server admin sees where someone is signed in; nobody else does", async () => {
    await browser(s, cy.token);
    const forAdmin = await s.call(s.adminToken, "GET", `/v1/people/${cy.id}`);
    expect(forAdmin.data.sessions).toEqual([
      expect.objectContaining({ kind: "web", label: "Firefox on Linux", current: false }),
      expect.objectContaining({ kind: "cli", label: "test-machine", current: false }),
    ]);
    expect((await s.call(ana.token, "GET", `/v1/people/${cy.id}`)).data).not.toHaveProperty("sessions");
  });

  test("whoever reads a workspace sees each member's status and last activity; anyone else gets 404", async () => {
    await s.call(cy.token, "GET", "/v1/workspaces");
    const r = await s.call(cy.token, "GET", "/v1/workspaces/alpha/members");
    expect(r.status).toBe(200);
    const m = (email: string) => r.data.members.find((x: any) => x.email === email);
    expect(m("cy@example.org")).toMatchObject({ userId: cy.id, role: "reader", status: "no-password" });
    expect(m("cy@example.org").lastActiveAt).toBeString();
    expect(m("inv@example.org")).toMatchObject({ userId: inv, status: "invited", lastActiveAt: null });
    expect(m("dee@example.org").status).toBe("disabled");
    expect((await s.call(eve.token, "GET", "/v1/workspaces/alpha/members")).status).toBe(404);
  });

  test("a member is named by email or by id, in the CLI's way and the web app's", async () => {
    const add = await s.call(bo.token, "PUT", `/v1/workspaces/beta/members/${eve.id}`, { role: "reader" });
    expect(add.status).toBe(200);
    expect(add.data.members.find((x: any) => x.userId === eve.id)).toMatchObject({ email: "eve@example.org", role: "reader", status: "no-password" });
    expect((await s.call(bo.token, "DELETE", "/v1/workspaces/beta/members/eve@example.org")).status).toBe(200);
    expect((await s.call(bo.token, "PUT", "/v1/workspaces/beta/members/424242", { role: "reader" })).status).toBe(404);
    // Admin routes take either too
    expect((await s.call(s.adminToken, "GET", `/v1/admin/sessions?user=${cy.id}`)).data.sessions.length).toBe(2);
  });
});

describe("a token or a connected app sees only the people of its workspaces (Joel, 2026-11-29)", () => {
  let s: TestServer;
  // Ana: editor of team, reader of side and of old (archived). Bo: reader of team. Cy: reader of side. Dee: in nothing.
  // Eve: only in old. Fay: editor of team, wrote there, disabled. Gil: admin of solo, which the server admin left. Hal:
  // wrote in team, then left it. The server admin made team, side and old, so is an admin of them.
  const who: Record<string, { id: number; token: string }> = {};
  const mcpClients: Client[] = [];

  beforeAll(async () => {
    s = startTestServer();
    for (const name of ["Ana", "Bo", "Cy", "Dee", "Eve", "Fay", "Gil", "Hal"]) who[name.toLowerCase()] = s.person(`${name.toLowerCase()}@example.org`, name);
    for (const slug of ["team", "side", "old", "solo"]) expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug })).status).toBe(201);
    const member = async (ws: string, name: string, role: string) => expect((await s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/members/${name}@example.org`, { role })).status).toBe(200);
    await member("team", "ana", "editor");
    await member("team", "bo", "reader");
    await member("team", "fay", "editor");
    await member("team", "hal", "editor");
    await member("side", "ana", "reader");
    await member("side", "cy", "reader");
    await member("old", "ana", "reader");
    await member("old", "eve", "reader");
    await member("solo", "gil", "admin");
    expect((await s.call(who.gil!.token, "DELETE", "/v1/workspaces/solo/members/admin@example.org")).status).toBe(200);
    for (const name of ["fay", "hal"]) {
      expect((await s.call(who[name]!.token, "PUT", `/v1/workspaces/team/files/${name}.md`, { content: `${name}\n` })).status).toBe(201);
    }
    expect((await s.call(s.adminToken, "DELETE", "/v1/workspaces/team/members/hal@example.org")).status).toBe(200);
    expect((await s.call(s.adminToken, "POST", "/v1/admin/users/fay@example.org/disable")).status).toBe(200);
    expect((await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/old/archived")).status).toBe(200);
  });
  afterAll(async () => {
    for (const c of mcpClients) await c.close();
    s.stop();
  });

  const directory = async (credential: string) => {
    const r = await s.call(credential, "GET", "/v1/people");
    expect(r.status).toBe(200);
    return r.data as { people: Array<{ email: string; workspaces: Array<{ slug: string }> }>; seenBy?: string };
  };
  const emails = (d: { people: Array<{ email: string }> }) => d.people.map((p) => p.email.split("@")[0]);

  /** A connected app of Ana's, as the consent page leaves one, and the MCP client it talks through */
  async function app(workspaces: string[] | null) {
    const ids = workspaces && workspaces.map((slug) => s.ctx.workspaces.get(slug)!.id);
    const opened = s.ctx.apps.open(
      who.ana!.id,
      { clientId: "https://helper.example.net/client.json", name: "Helper", redirectUri: "https://helper.example.net/back", refresh: false, resource: mcpResource(s.ctx.config) },
      { workspaceIds: ids, access: "read", days: 30 },
    );
    const c = new Client({ name: "helper", version: "1.0.0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${s.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${opened.tokens.accessToken}` } } }));
    mcpClients.push(c);
    return c;
  }

  test("a session sees everyone, as before: the directory of its person, whatever its tokens see", async () => {
    const d = await directory(who.ana!.token);
    expect(emails(d)).toEqual(["admin", "ana", "bo", "cy", "dee", "eve", "gil", "hal"]);
    expect(d).not.toHaveProperty("seenBy");
    expect((await s.call(who.ana!.token, "GET", `/v1/people/${who.gil!.id}`)).status).toBe(200);
    // A server admin's session, every account
    expect(emails(await directory(s.adminToken))).toEqual(["admin", "ana", "bo", "cy", "dee", "eve", "fay", "gil", "hal"]);
  });

  test("a token of one workspace: its members and its person, never a disabled one, nor who left", async () => {
    const d = await directory(s.token(who.ana!.id, { workspaces: ["team"] }));
    expect(emails(d)).toEqual(["admin", "ana", "bo"]);
    expect(d.seenBy).toBe("token");
    expect(new Set(d.people.flatMap((p) => p.workspaces.map((w) => w.slug)))).toEqual(new Set(["team"]));
  });

  test("a token of all its person's workspaces: the members of each, not of an archived one", async () => {
    expect(emails(await directory(s.token(who.ana!.id, { workspaces: "all" })))).toEqual(["admin", "ana", "bo", "cy"]);
    // Someone who shares no workspace sees only themselves
    expect(emails(await directory(s.token(who.dee!.id, { workspaces: "all" })))).toEqual(["dee"]);
    // A server admin's token is no server admin: the people of the workspaces they are in, not Gil's solo
    const admins = await directory(s.token(s.ctx.users.byEmail("admin@example.org")!.id, { workspaces: "all", access: "write" }));
    expect(emails(admins)).toEqual(["admin", "ana", "bo", "cy"]);
    expect(admins.people[0]).not.toHaveProperty("status");
  });

  test("anyone else is someone who doesn't exist, on every route that names a person", async () => {
    const token = s.token(who.ana!.id, { workspaces: ["team"] });
    for (const path of [`/v1/people/${who.gil!.id}`, "/v1/people/gil@example.org", `/v1/people/${who.gil!.id}/photo`]) {
      const hidden = await s.call(token, "GET", path);
      const nobody = await s.call(token, "GET", path.replace(/\/people\/[^/]+/, "/people/nobody@example.org"));
      expect([path, hidden.status, hidden.data.error.code, hidden.data.error.hint]).toEqual([path, 404, "not_found", nobody.data.error.hint]);
      expect(hidden.data.error.message).toBe(nobody.data.error.message.replace("nobody@example.org", path.includes("@") ? "gil@example.org" : String(who.gil!.id)));
      expect(hidden.data.error.hint).toBe("This token sees only the people of the workspaces it reaches: `fontego people` lists them.");
    }
    // Someone it sees answers as before: one person, and their photo when they have one
    expect((await s.call(token, "GET", `/v1/people/${who.bo!.id}`)).data).toMatchObject({ email: "bo@example.org", workspaces: [{ slug: "team", role: "reader" }] });
    expect((await s.call(token, "GET", `/v1/people/${who.bo!.id}/photo`)).data.error.message).toBe("Bo has no photo.");
    // ...and its own person always
    expect((await s.call(s.token(who.dee!.id, { workspaces: "all" }), "GET", "/v1/people/dee@example.org")).status).toBe(200);
  });

  test("what a workspace shows every reader, a token that reads it sees too: its members, archived ones included", async () => {
    const token = s.token(who.ana!.id, { workspaces: "all" });
    const members = await s.call(token, "GET", "/v1/workspaces/old/members");
    expect(members.status).toBe(200);
    expect(members.data.members.map((m: any) => m.email)).toContain("eve@example.org");
    expect((await s.call(token, "GET", "/v1/people/eve@example.org")).status).toBe(404);
  });

  test("activity follows anyone who made a change it reads, and tells nothing of anyone else", async () => {
    const token = s.token(who.ana!.id, { workspaces: ["team"] });
    const by = async (credential: string, person: string) => {
      const r = await s.call(credential, "GET", `/v1/activity?person=${encodeURIComponent(person)}`);
      return { status: r.status, authors: (r.data.commits ?? []).map((c: any) => c.by.user?.email), error: r.data.error };
    };
    // Hal left team: the token doesn't see him in People, but his changes there are in what it reads
    expect(await by(token, "hal@example.org")).toEqual({ status: 200, authors: ["hal@example.org"], error: undefined });
    expect((await by(token, String(who.hal!.id))).authors).toEqual(["hal@example.org"]);
    expect((await s.call(token, "GET", `/v1/people/${who.hal!.id}`)).status).toBe(404);
    // Gil wrote nothing it reads: by id, the same 404 as an id nobody has; by email, an author with no changes
    const gil = await by(token, String(who.gil!.id));
    const nobody = await by(token, "999999");
    expect([gil.status, gil.error.code, gil.error.hint]).toEqual([404, nobody.error.code, nobody.error.hint]);
    expect(await by(token, "gil@example.org")).toEqual({ status: 200, authors: [], error: undefined });
    // A session follows a disabled author too, by email or id, where it reads their changes; elsewhere they don't exist
    expect((await by(who.bo!.token, "fay@example.org")).authors).toEqual(["fay@example.org"]);
    expect((await by(who.bo!.token, String(who.fay!.id))).authors).toEqual(["fay@example.org"]);
    expect((await by(who.cy!.token, String(who.fay!.id))).status).toBe(404);
  });

  test("the CLI says the list is only the people of its workspaces", async () => {
    const op = OPERATIONS.find((o) => o.method === "GET" && o.path === "/people")!;
    const output = "command" in op.cli ? op.cli.command.output : null;
    const token = s.token(who.ana!.id, { workspaces: ["team"] });
    expect(renderOutput(output!, await directory(token), {}).trimEnd().split("\n").at(-1)).toBe("Only the people of the workspaces this token reaches, and you.");
    expect(renderOutput(output!, await directory(who.ana!.token), {})).not.toContain("Only the people");
  });

  test("a connected app, through the MCP: the people of the workspaces it reaches, and it says so", async () => {
    const side = await app(["side"]);
    const r = (await side.callTool({ name: "people", arguments: {} })) as any;
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.seenBy).toBe("app");
    expect(r.structuredContent.people.map((p: any) => p.email)).toEqual(["admin@example.org", "ana@example.org", "cy@example.org"]);
    expect((r.content as Array<{ text: string }>).map((b) => b.text).join("")).toContain("Only the people of the workspaces this app reaches, and you.");
    const hidden = (await side.callTool({ name: "people_show", arguments: { email: "bo@example.org" } })) as any;
    expect(hidden.isError).toBe(true);
    expect((hidden.content as Array<{ text: string }>).map((b) => b.text).join("")).toContain("This connected app sees only the people of the workspaces it reaches");
    const all = await app(null);
    const everyone = (await all.callTool({ name: "people", arguments: {} })) as any;
    expect(everyone.structuredContent.people.map((p: any) => p.email)).toEqual(["admin@example.org", "ana@example.org", "bo@example.org", "cy@example.org"]);
    // Its tool says so, for whoever reads the list
    const tool = (await side.listTools()).tools.find((t) => t.name === "people")!;
    expect(tool.description).toContain("through a token or a connected app, only the people of the workspaces it reaches");
  });
});

describe("last activity", () => {
  let s: TestServer;
  beforeAll(() => {
    s = startTestServer();
  });
  afterAll(() => s.stop());

  const lastActive = (id: number) => (s.ctx.db.query("SELECT last_active_at AS at FROM users WHERE id = ?").get(id) as { at: string | null }).at;

  test("a call moves it forward, at most once a minute; a call without a credential doesn't", async () => {
    const ana = s.person("ana@example.org");
    expect(lastActive(ana.id)).toBeNull();
    await s.call("fontego_nope", "GET", "/v1/me");
    expect(lastActive(ana.id)).toBeNull();
    await s.call(ana.token, "GET", "/v1/me");
    const first = lastActive(ana.id)!;
    expect(Date.now() - Date.parse(first)).toBeLessThan(5000);
    await s.call(ana.token, "GET", "/v1/workspaces");
    expect(lastActive(ana.id)).toBe(first);
    s.ctx.db.query("UPDATE users SET last_active_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", ana.id);
    await s.call(ana.token, "GET", "/v1/workspaces");
    expect(lastActive(ana.id)! > first).toBe(true);
  });

  test("signing in counts, though it is a call without a credential yet", async () => {
    const bo = await withPassword(s, "bo@example.org", "Bo");
    s.ctx.db.run("UPDATE users SET last_active_at = NULL WHERE id = ?", [bo.id]);
    const res = await fetch(`${s.url}/v1/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "bo@example.org", password: GOOD }) });
    expect(res.status).toBe(200);
    expect(lastActive(bo.id)).toBeString();
  });

  test("a database from before keeps everyone's last activity, read once from the log", () => {
    const dir = tempDir();
    const path = join(dir, "gate.db");
    const mine = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN last_active_at"));
    expect(mine).toBeGreaterThan(0);
    const old = new Database(path, { create: true });
    for (let v = 0; v < mine; v++) old.run(MIGRATIONS[v]!);
    old.run(`PRAGMA user_version = ${mine}`);
    old.run("INSERT INTO users (id, email, name, created_at) VALUES (1, 'ana@example.org', 'Ana', '2026-01-01T00:00:00.000Z'), (2, 'bo@example.org', 'Bo', '2026-01-01T00:00:00.000Z')");
    old.run("INSERT INTO workspaces (id, slug, created_at) VALUES (1, 'notes', '2026-01-01T00:00:00.000Z')");
    old.run("INSERT INTO members (workspace_id, user_id, role) VALUES (1, 1, 'admin')");
    for (const at of ["2026-03-01T10:00:00.000Z", "2026-03-04T09:30:00.000Z", "2026-03-02T08:00:00.000Z"]) {
      old.query("INSERT INTO access_log (at, user_id, method, route, status) VALUES (?, 1, 'GET', 'me', 200)").run(at);
    }
    old.run("INSERT INTO access_log (at, user_id, method, route, status) VALUES ('2026-03-05T00:00:00.000Z', NULL, 'GET', 'instance', 200)");
    // Someone removed before, whose id only the change log still names
    old.run("INSERT INTO changes (workspace, commit_id, user_id, token_id, paths, created_at) VALUES ('notes', 'abc', 9, 1, '[]', '2026-02-01T00:00:00.000Z')");
    old.close();

    const db = openDatabase(path);
    try {
      expect(db.query("SELECT email, last_active_at AS at FROM users ORDER BY id").all()).toEqual([
        { email: "ana@example.org", at: "2026-03-04T09:30:00.000Z" },
        { email: "bo@example.org", at: null },
      ]);
      expect(db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'members_user'").get()).toEqual({ name: "members_user" });
      expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(MIGRATIONS.length);
      // The next account doesn't take an id the history still names
      expect(new Users(db).create("new@example.org", "").id).toBe(10);
    } finally {
      db.close();
    }
  });
});

test("an account's id is never given again, though the account with the highest one is removed", async () => {
  const s = startTestServer();
  try {
    const gone = s.person("gone@example.org");
    expect((await s.call(s.adminToken, "DELETE", `/v1/admin/users/${gone.id}`, { confirm: true })).status).toBe(200);
    const next = await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "next@example.org" });
    expect(next.data.user.id).toBe(gone.id + 1);
    expect((await s.call(s.adminToken, "GET", `/v1/people/${gone.id}`)).status).toBe(404);
  } finally {
    s.stop();
  }
});

describe("your account", () => {
  let s: TestServer;
  let ana: { id: number; token: string };
  let bo: { id: number; token: string };
  beforeAll(() => {
    s = startTestServer();
    ana = s.person("ana@example.org", "Ana");
    bo = s.person("bo@example.org", "Bo");
  });
  afterAll(() => s.stop());

  test("your name: trimmed, never empty, and others see it at once", async () => {
    const r = await s.call(ana.token, "PATCH", "/v1/me", { name: "  Ana Ruiz " });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ user: { id: ana.id, email: "ana@example.org", name: "Ana Ruiz", isAdmin: false }, credential: { type: "session", kind: "cli" } });
    expect((await s.call(bo.token, "GET", `/v1/people/${ana.id}`)).data.name).toBe("Ana Ruiz");
    for (const [body, says] of [
      [{ name: "   " }, "can't be empty"],
      [{ name: "x".repeat(201) }, "200 characters"],
      [{}, "say what to change"],
    ] as const) {
      const bad = await s.call(ana.token, "PATCH", "/v1/me", body);
      expect(bad.status).toBe(400);
      expect(bad.data.error.code).toBe("invalid_body");
      expect(bad.data.error.message).toContain(says);
    }
    // Nobody changes their own email: there is no field for it
    const email = await s.call(ana.token, "PATCH", "/v1/me", { name: "Ana Ruiz", email: "other@example.org" });
    expect(email.status).toBe(200);
    expect(email.data.user.email).toBe("ana@example.org");
  });

  test("your sessions: only yours, newest first, the one in use marked", async () => {
    const first = await browser(s, ana.token);
    const second = await browser(s, ana.token);
    await browser(s, bo.token);
    const mine = await withCookie(s, second, "GET", "/v1/me/sessions");
    expect(mine.status).toBe(200);
    // The two browsers, and the CLI she signed in with first
    expect(mine.data.sessions.map((x: any) => [x.kind, x.current])).toEqual([
      ["web", true],
      ["web", false],
      ["cli", false],
    ]);
    expect(mine.data.sessions[0]).toMatchObject({ kind: "web", label: "Firefox on Linux" });
    expect(mine.data.sessions[0].id).toBeGreaterThan(mine.data.sessions[1].id);
    // From the CLI, the CLI's is the one in use
    expect((await s.call(ana.token, "GET", "/v1/me/sessions")).data.sessions.map((x: any) => x.current)).toEqual([false, false, true]);
    // A token sees no sessions: it isn't one, and doesn't manage the account
    const token = s.token(ana.id);
    expect((await s.call(token, "GET", "/v1/me/sessions")).data.error).toMatchObject({ code: "token_not_allowed" });
    expect((await withCookie(s, first, "GET", "/v1/me")).status).toBe(200);
  });

  test("closing one of yours signs that browser out; someone else's is 404 and stays open", async () => {
    const other = await browser(s, ana.token);
    const here = await browser(s, ana.token);
    const bos = await browser(s, bo.token);
    const list = (await withCookie(s, here, "GET", "/v1/me/sessions")).data.sessions as any[];
    const otherId = list.find((x) => !x.current).id as number;
    const boId = (await withCookie(s, bos, "GET", "/v1/me/sessions")).data.sessions.find((x: any) => x.current).id as number;

    const theirs = await withCookie(s, here, "DELETE", `/v1/me/sessions/${boId}`);
    expect(theirs.status).toBe(404);
    expect(theirs.data.error.hint).toContain("fontego account sessions");
    expect((await withCookie(s, bos, "GET", "/v1/me")).status).toBe(200);
    for (const id of ["999999", "abc"]) expect((await withCookie(s, here, "DELETE", `/v1/me/sessions/${id}`)).status).toBe(404);

    const closed = await withCookie(s, here, "DELETE", `/v1/me/sessions/${otherId}`);
    expect(closed.status).toBe(200);
    expect(closed.data).toEqual({ closed: otherId, current: false });
    expect(closed.res.headers.get("set-cookie")).toBeNull();
    expect((await withCookie(s, other, "GET", "/v1/me")).status).toBe(401);
    // Closed is closed: again, it isn't there
    expect((await withCookie(s, here, "DELETE", `/v1/me/sessions/${otherId}`)).status).toBe(404);
  });

  test("renaming one of yours, from a browser or the CLI; someone else's, a closed one or a token can't", async () => {
    const laptop = await browser(s, ana.token);
    const bos = await browser(s, bo.token);
    const mine = (await withCookie(s, laptop, "GET", "/v1/me/sessions")).data.sessions as any[];
    const here = mine.find((x) => x.current).id as number;
    const cli = mine.find((x) => x.kind === "cli").id as number;

    const renamed = await withCookie(s, laptop, "PATCH", `/v1/me/sessions/${here}`, { label: "  Work laptop  " });
    expect(renamed.status).toBe(200);
    expect(renamed.data).toMatchObject({ id: here, kind: "web", label: "Work laptop", current: true });
    // From the CLI too, any of hers; the list says the new names
    expect((await s.call(ana.token, "PATCH", `/v1/me/sessions/${cli}`, { label: "Agent VPS" })).data).toMatchObject({ id: cli, label: "Agent VPS", current: true });
    const listed = (await s.call(ana.token, "GET", "/v1/me/sessions")).data.sessions as any[];
    expect([listed.find((x) => x.id === here).label, listed.find((x) => x.id === cli).label]).toEqual(["Work laptop", "Agent VPS"]);
    // A server admin sees the name too
    expect(((await s.call(s.adminToken, "GET", "/v1/admin/sessions")).data.sessions as any[]).find((x) => x.id === cli).label).toBe("Agent VPS");

    // Someone else's is 404 and keeps its name; so is one that doesn't exist, or is closed
    const boId = (await withCookie(s, bos, "GET", "/v1/me/sessions")).data.sessions.find((x: any) => x.current).id as number;
    const theirs = await withCookie(s, laptop, "PATCH", `/v1/me/sessions/${boId}`, { label: "Mine now" });
    expect([theirs.status, theirs.data.error.hint]).toEqual([404, expect.stringContaining("fontego account sessions")]);
    expect((await withCookie(s, bos, "GET", "/v1/me/sessions")).data.sessions.find((x: any) => x.id === boId).label).toBe("Firefox on Linux");
    for (const id of ["999999", "abc"]) expect((await withCookie(s, laptop, "PATCH", `/v1/me/sessions/${id}`, { label: "x" })).status).toBe(404);
    const gone = await browser(s, ana.token);
    const goneId = (await withCookie(s, gone, "GET", "/v1/me/sessions")).data.sessions.find((x: any) => x.current).id;
    await withCookie(s, laptop, "DELETE", `/v1/me/sessions/${goneId}`);
    expect((await withCookie(s, laptop, "PATCH", `/v1/me/sessions/${goneId}`, { label: "x" })).status).toBe(404);

    // A name is one line, not empty, at most 80 characters
    for (const [label, says] of [["   ", "can't be empty"], ["x".repeat(81), "80 characters"], ["two\nlines", "one line"]] as const) {
      const bad = await withCookie(s, laptop, "PATCH", `/v1/me/sessions/${here}`, { label });
      expect([bad.status, bad.data.error.code, bad.data.error.message]).toEqual([400, "invalid_body", expect.stringContaining(says)]);
    }
    // A token isn't a session, and doesn't manage the account
    expect((await s.call(s.token(ana.id), "PATCH", `/v1/me/sessions/${cli}`, { label: "x" })).data.error).toMatchObject({ code: "token_not_allowed" });
  });

  test("closing the one in use is signing out: the browser's cookie goes too", async () => {
    const here = await browser(s, ana.token);
    const id = (await withCookie(s, here, "GET", "/v1/me/sessions")).data.sessions.find((x: any) => x.current).id;
    const out = await withCookie(s, here, "DELETE", `/v1/me/sessions/${id}`);
    expect(out.data).toEqual({ closed: id, current: true });
    expect(out.res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await withCookie(s, here, "GET", "/v1/me")).status).toBe(401);
    // Without the header other sites can't send, a browser's cookie closes nothing
    const again = await browser(s, ana.token);
    const sid = (await withCookie(s, again, "GET", "/v1/me/sessions")).data.sessions.find((x: any) => x.current).id;
    const forged = await fetch(`${s.url}/v1/me/sessions/${sid}`, { method: "DELETE", headers: { cookie: again } });
    expect(forged.status).toBe(403);
  });

  test("a server admin's lists mark their own session in use too", async () => {
    const admin = await browser(s, s.adminToken);
    const all = await withCookie(s, admin, "GET", "/v1/admin/sessions");
    expect(all.data.sessions.filter((x: any) => x.current).map((x: any) => x.user.email)).toEqual(["admin@example.org"]);
  });
});

describe("a server admin changes someone's name and email", () => {
  let s: TestServer;
  beforeAll(() => {
    s = startTestServer({ mail: true });
  });
  afterAll(() => s.stop());

  const edit = (who: string, body: unknown, token = s.adminToken) => s.call(token, "PATCH", `/v1/admin/users/${who}`, body);

  test("only a server admin, with something to change, and a name never empty", async () => {
    const ana = s.person("ana@example.org", "Ana");
    expect((await edit("bo@example.org", { name: "Bo" }, ana.token)).status).toBe(403);
    expect((await edit("ana@example.org", {})).data.error.message).toContain("say what to change");
    expect((await edit("ana@example.org", { name: "" })).status).toBe(400);
    expect((await edit("ana@example.org", { email: "not an address" })).status).toBe(400);
    expect((await edit("nobody@example.org", { name: "X" })).status).toBe(404);
    const sent = s.sent.length;
    const r = await edit(String(ana.id), { name: "Ana Ruiz" });
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ user: expect.objectContaining({ id: ana.id, email: "ana@example.org", name: "Ana Ruiz" }) });
    expect(s.sent.length).toBe(sent);
  });

  test("an address that has an account already is a 409, whatever its capitals", async () => {
    s.person("cy@example.org");
    const dee = s.person("dee@example.org");
    const r = await edit("dee@example.org", { email: "CY@example.org" });
    expect(r.status).toBe(409);
    expect(r.data.error).toMatchObject({ code: "email_taken" });
    expect(r.data.error.hint).toContain("one account");
    expect(s.ctx.users.byId(dee.id)!.email).toBe("dee@example.org");
  });

  test("only its capitals: the same address to sign in with, so nothing else happens", async () => {
    const eve = await withPassword(s, "eve@example.org", "Eve");
    const sent = s.sent.length;
    const r = await edit("eve@example.org", { email: "Eve@Example.org" });
    expect(r.status).toBe(200);
    expect(r.data.user.email).toBe("Eve@Example.org");
    expect(r.data.emailChange).toBeUndefined();
    expect(s.sent.length).toBe(sent);
    expect((await signIn(s, "eve@example.org")).status).toBe(200);
    expect((await s.call(eve.token, "GET", "/v1/me")).data.user.email).toBe("Eve@Example.org");
  });

  test("a new address: both get a notice, links sent to the old one stop working, sessions stay, history keeps its author", async () => {
    const fay = await withPassword(s, "fay@example.org", "Fay");
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "notes" });
    await s.call(s.adminToken, "PUT", "/v1/workspaces/notes/members/fay@example.org", { role: "editor" });
    const before = await s.call(fay.token, "POST", "/v1/workspaces/notes/changes", { baseCommit: null, message: "Before", ops: [{ op: "put", path: "a.md", content: "a", baseHash: null }] });
    expect(before.status).toBe(201);
    const cookie = await browser(s, fay.token);
    const reset = await s.call(s.adminToken, "POST", "/v1/admin/users/fay@example.org/password-reset");
    const resetLink = linkToken(s.sent.at(-1)!.text)!;
    expect(reset.status).toBe(201);
    const sent = s.sent.length;

    const r = await edit(String(fay.id), { email: "fay@new.example.org" });
    expect(r.status).toBe(200);
    expect(r.data.user).toMatchObject({ id: fay.id, email: "fay@new.example.org", status: "active" });
    expect(r.data.emailChange).toEqual({ previous: "fay@example.org", previousNotice: { status: "sent" }, newAddress: { kind: "notice", delivery: { status: "sent" } } });
    const mails = s.sent.slice(sent);
    expect(mails.map((m) => m.to).sort()).toEqual(["fay@example.org", "fay@new.example.org"]);
    const toOld = mails.find((m) => m.to === "fay@example.org")!;
    expect(toOld.text).toContain("no longer work");
    // The old address may be someone else's: it isn't told the new one
    expect(toOld.text).not.toContain("fay@new.example.org");

    expect((await fetch(`${s.url}/v1/links/${resetLink}`)).status).toBe(404);
    expect((await withCookie(s, cookie, "GET", "/v1/me")).data.user.email).toBe("fay@new.example.org");
    expect((await s.call(fay.token, "GET", "/v1/me")).status).toBe(200);
    expect((await signIn(s, "fay@example.org")).status).toBe(401);
    expect((await signIn(s, "fay@new.example.org")).status).toBe(200);

    await s.call(fay.token, "POST", "/v1/workspaces/notes/changes", { baseCommit: null, message: "After", ops: [{ op: "put", path: "b.md", content: "b", baseHash: null }] });
    const history = (await s.call(fay.token, "GET", "/v1/workspaces/notes/history")).data.commits as any[];
    const by = (message: string) => history.find((c) => c.message.startsWith(message));
    expect(by("Before").author.email).toBe("fay@example.org");
    expect(by("After").author.email).toBe("fay@new.example.org");
    expect([by("Before").trailers["User-Id"], by("After").trailers["User-Id"]]).toEqual([String(fay.id), String(fay.id)]);
  });

  test("an account without a password, and no invitation waiting, is told how to get one", async () => {
    s.person("ivy@example.org", "Ivy");
    const sent = s.sent.length;
    const r = await edit("ivy@example.org", { email: "ivy@new.example.org" });
    expect(r.data.emailChange.newAddress).toEqual({ kind: "notice", delivery: { status: "sent" } });
    const toNew = s.sent.slice(sent).find((m) => m.to === "ivy@new.example.org")!;
    expect(toNew.text).toContain("no password yet");
    expect(toNew.text).not.toContain("password stays the same");
  });

  test("an invitation that was waiting goes again, to the new address, in place of its notice", async () => {
    const first = await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "gil@exmaple.org", name: "Gil" });
    const oldLink = linkToken(s.sent.at(-1)!.text)!;
    const sent = s.sent.length;
    const r = await edit("gil@exmaple.org", { email: "gil@example.org" });
    expect(r.data.user.status).toBe("invited");
    expect(r.data.emailChange).toMatchObject({ previous: "gil@exmaple.org", previousNotice: { status: "sent" }, newAddress: { kind: "invitation", delivery: { status: "sent" } } });
    expect(r.data.emailChange.newAddress.expiresAt).toBeString();
    const mails = s.sent.slice(sent);
    expect(mails.map((m) => [m.to, m.subject.startsWith("You're invited")]).sort()).toEqual([
      ["gil@example.org", true],
      ["gil@exmaple.org", false],
    ]);
    expect((await fetch(`${s.url}/v1/links/${oldLink}`)).status).toBe(404);
    const fresh = linkToken(mails.find((m) => m.to === "gil@example.org")!.text)!;
    expect(await fetch(`${s.url}/v1/links/${fresh}`).then((x) => x.json())).toMatchObject({ purpose: "invite", email: "gil@example.org" });
    expect(first.data.user.id).toBe(r.data.user.id);
  });
});

test("without SMTP, the notices and the new invitation wait in the outbox, the link there for the admin", async () => {
  const s = startTestServer();
  try {
    await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "hal@exmaple.org" });
    const r = await s.call(s.adminToken, "PATCH", "/v1/admin/users/hal@exmaple.org", { email: "hal@example.org", name: "Hal" });
    expect(r.status).toBe(200);
    expect(r.data.emailChange.previousNotice).toEqual({ status: "held", reason: "no SMTP is configured" });
    expect(r.data.emailChange.newAddress).toMatchObject({ kind: "invitation", delivery: { status: "held" } });
    const link = r.data.emailChange.newAddress.delivery.link as string;
    expect(linkToken(link)).toBeTruthy();
    const outbox = (await s.call(s.adminToken, "GET", "/v1/admin/mail/outbox")).data.messages as any[];
    expect(outbox.filter((m) => m.kind === "email-changed").map((m) => [m.to, m.link])).toEqual([["hal@exmaple.org", null]]);
    expect(outbox.find((m) => m.to === "hal@example.org")).toMatchObject({ kind: "invitation", link });
  } finally {
    s.stop();
  }
});

describe("what someone outside can't learn (2026-11-28)", () => {
  let t: TestServer;
  let olga: { token: string; id: number }; // admin of team
  let zed: { token: string; id: number }; // disabled
  let out: { token: string; id: number }; // in no workspace
  beforeAll(async () => {
    t = startTestServer();
    olga = t.person("olga@example.org", "Olga");
    zed = t.person("zed@example.org", "Zed");
    out = t.person("out@example.org", "Out");
    await t.call(t.adminToken, "POST", "/v1/workspaces", { slug: "team" });
    await t.call(t.adminToken, "PUT", "/v1/workspaces/team/members/olga@example.org", { role: "admin" });
    expect((await t.call(t.adminToken, "POST", "/v1/admin/users/zed@example.org/disable")).status).toBe(200);
  });
  afterAll(() => t.stop());

  test("a disabled account is nobody to anyone but a server admin: not in activity's filter, nor as a new member", async () => {
    const missing = await t.call(olga.token, "GET", "/v1/activity?person=999999");
    const disabled = await t.call(olga.token, "GET", `/v1/activity?person=${zed.id}`);
    expect([disabled.status, disabled.data.error?.code]).toEqual([missing.status, missing.data.error?.code]);
    expect((await t.call(t.adminToken, "GET", `/v1/activity?person=${zed.id}`)).status).toBe(200);
    const added = await t.call(olga.token, "PUT", `/v1/workspaces/team/members/${zed.id}`, { role: "reader" });
    expect(added.status).toBe(404);
    expect(JSON.stringify(added.data)).not.toContain("zed@example.org");
  });

  test("taking out someone who isn't in a workspace tells them nothing of it", async () => {
    const stream = await openStream(t.url, out.token);
    await stream.next("ready");
    expect((await t.call(olga.token, "DELETE", "/v1/workspaces/team/members/out@example.org")).status).toBe(200);
    await Bun.sleep(300);
    expect(stream.got.filter((g) => g.type === "workspaces")).toEqual([]);
    stream.close();
  });
});
