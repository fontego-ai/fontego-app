// Each person's own tokens, for CI and scripts: made and revoked from a session, always with an end, and reaching only
// what they say. What a token may do is checked in one place (workspaces.ts, reach), so the table below goes through
// every operation there is: one added later is checked without anyone remembering to.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { TOKEN_EXPIRES_HEADER } from "@fontego/core";
import { MAX_LIVE_TOKENS } from "../src/accounts/tokens.ts";
import { Users } from "../src/accounts/users.ts";
import { openDatabase } from "../src/db/database.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { OPERATIONS } from "../src/operations.ts";
import { openStream, startTestServer, tempDir, type TestServer } from "./helpers.ts";

let s: TestServer;
let adminId: number;
let ana: { token: string; id: number }; // admin of team and other, not in solo
let bo: { token: string; id: number }; // reader of team, editor of other
const DAY = 86_400_000;

beforeAll(async () => {
  s = startTestServer({ mail: true });
  adminId = s.ctx.users.byEmail("admin@example.org")!.id;
  ana = s.person("ana@example.org", "Ana");
  bo = s.person("bo@example.org", "Bo");
  for (const slug of ["team", "other", "solo"]) expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug, category: "Clients" })).status).toBe(201);
  const role = (ws: string, email: string, r: string) => s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/members/${email}`, { role: r });
  await role("team", "ana@example.org", "admin");
  await role("other", "ana@example.org", "admin");
  await role("team", "bo@example.org", "reader");
  await role("other", "bo@example.org", "editor");
  for (const ws of ["team", "other", "solo"]) expect((await put(s.adminToken, ws, "notes/start.md", `# ${ws}\n`)).status).toBe(201);
});
afterAll(() => s.stop());

const put = (token: string, ws: string, path: string, content: string) => s.call(token, "PUT", `/v1/workspaces/${ws}/files/${path}`, { content });
const make = (token: string, body: object) => s.call(token, "POST", "/v1/me/tokens", body);

describe("your tokens", () => {
  test("made once with their secret, listed without it, revoked at once", async () => {
    const made = await make(ana.token, { name: "CI of the website", workspaces: "team" });
    expect(made.status).toBe(201);
    const t = made.data;
    expect(t.token).toStartWith("fontego_pat_");
    expect(t.token.length).toBe("fontego_pat_".length + 43);
    expect(t).toMatchObject({ name: "CI of the website", hint: t.token.slice(0, 18), scope: { workspaces: ["team"], access: "read" }, createdBy: null, lastUsedAt: null });
    // 90 days unless it says
    expect(Date.parse(t.expiresAt) - Date.parse(t.createdAt)).toBe(90 * DAY);

    const listed = (await s.call(ana.token, "GET", "/v1/me/tokens")).data.tokens;
    const { token: _, ...shown } = t;
    expect(listed[0]).toEqual(shown);
    expect(JSON.stringify(listed)).not.toContain(t.token);
    // Someone else's list doesn't have it, and they can't revoke it
    expect((await s.call(bo.token, "GET", "/v1/me/tokens")).data.tokens).toEqual([]);
    const theirs = await s.call(bo.token, "DELETE", `/v1/me/tokens/${t.id}`);
    expect([theirs.status, theirs.data.error.hint]).toEqual([404, "`fontego account tokens` lists yours."]);

    expect((await s.call(t.token, "GET", "/v1/workspaces/team")).status).toBe(200);
    expect((await s.call(ana.token, "DELETE", `/v1/me/tokens/${t.id}`)).data).toEqual({ revoked: t.id });
    expect((await s.call(t.token, "GET", "/v1/workspaces/team")).status).toBe(401);
    expect((await s.call(ana.token, "DELETE", `/v1/me/tokens/${t.id}`)).status).toBe(404);
    expect((await s.call(ana.token, "DELETE", "/v1/me/tokens/abc")).status).toBe(404);
    expect((await s.call(ana.token, "GET", "/v1/me/tokens")).data.tokens.some((x: any) => x.id === t.id)).toBe(false);
  });

  test("what a new one takes: a name, its workspaces (some or all), at most a year", async () => {
    const refused = async (body: object) => (await make(ana.token, body)).data.error;
    expect((await refused({ name: "x" })).message).toContain("--all");
    expect((await refused({ name: "", all: true })).message).toContain("name");
    expect((await refused({ name: "x", workspaces: [] })).code).toBe("invalid_body");
    expect((await refused({ name: "x", all: true, expiresInDays: 366 })).message).toContain("365");
    expect((await refused({ name: "x", all: true, expiresInDays: 0 })).code).toBe("invalid_body");
    expect((await refused({ name: "x", all: true, access: "admin" })).code).toBe("invalid_body");
    // A workspace that isn't theirs is the same 404 as anywhere: nothing says it exists
    const solo = await refused({ name: "x", workspaces: "team,solo" });
    expect(solo).toMatchObject({ code: "not_found", message: 'No workspace "solo" for you.' });
    expect((await refused({ name: "x", workspaces: "nowhere" })).message).toBe('No workspace "nowhere" for you.');

    const both = (await make(ana.token, { name: "both", workspaces: " other , team,team", access: "write", expiresInDays: 365 })).data;
    expect(both.scope).toEqual({ workspaces: ["other", "team"], access: "write" });
    expect(Date.parse(both.expiresAt) - Date.parse(both.createdAt)).toBe(365 * DAY);
    const all = (await make(ana.token, { name: "all", all: true })).data;
    expect(all.scope).toEqual({ workspaces: "all", access: "read" });
  });

  test(`at most ${MAX_LIVE_TOKENS} that still work per person; one revoked or ended makes room`, async () => {
    const carl = s.person("carl@example.org");
    const ids: number[] = [];
    for (let i = 0; i < MAX_LIVE_TOKENS; i++) ids.push(s.ctx.tokens.issue(carl.id, { name: `t${i}`, all: true }, carl.id).id);
    const over = await make(carl.token, { name: "one more", all: true });
    expect([over.status, over.data.error.code]).toEqual([409, "too_many_tokens"]);
    expect(over.data.error.hint).toContain("fontego account tokens revoke");
    expect((await s.call(carl.token, "DELETE", `/v1/me/tokens/${ids[0]}`)).status).toBe(200);
    s.ctx.db.run("UPDATE tokens SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", [ids[1]!]);
    expect((await make(carl.token, { name: "one more", all: true })).status).toBe(201);
    expect((await make(carl.token, { name: "and another", all: true })).status).toBe(201);
    expect((await make(carl.token, { name: "too many", all: true })).status).toBe(409);
  });

  test("a token doesn't manage your account: no tokens, sessions, name or preferences, and no web app", async () => {
    const t = s.token(ana.id);
    for (const [method, path] of [
      ["GET", "/v1/me/tokens"],
      ["POST", "/v1/me/tokens"],
      ["GET", "/v1/me/sessions"],
      ["PATCH", "/v1/me"],
      ["GET", "/v1/me/preferences"],
      ["POST", "/v1/session/code"],
    ] as const) {
      const r = await s.call(t, method, path, method === "GET" ? undefined : {});
      expect([path, r.status, r.data.error.code]).toEqual([path, 403, "token_not_allowed"]);
      expect(r.data.error.hint).toBe(`Sign in as yourself: fontego login ${s.ctx.config.publicUrl.replace(/\/+$/, "")} (or use the web app).`);
    }
    // Who it is, it may ask
    expect((await s.call(t, "GET", "/v1/me")).data.user.email).toBe("ana@example.org");
  });
});

/** A sample value for each parameter of a route, to call every operation without knowing it. */
const SAMPLE: Record<string, string> = { person: "ana@example.org", path: "notes/start.md", pattern: "x/**", folder: "notes", id: "1", key: "displayName", code: "BCDFGHJK", token: "x" };
const fill = (path: string, ws: string) => `/v1${path}`.replace(/\{\+?([A-Za-z0-9_]+)\}/g, (_, name: string) => (name === "workspace" ? ws : (SAMPLE[name] ?? "x")));

describe("what a token reaches, checked for every operation", () => {
  let read: string; // team, only reading
  let write: string; // team, also writing
  let adminsToken: string; // every workspace of a server admin
  beforeAll(() => {
    read = s.token(ana.id, { workspaces: ["team"], access: "read" });
    write = s.token(ana.id, { workspaces: ["team"], access: "write" });
    adminsToken = s.token(adminId, { workspaces: "all", access: "write" });
  });

  test("out of its scope, a workspace is the same 404 as for someone who isn't a member", async () => {
    const ops = OPERATIONS.filter((o) => typeof o.access === "object");
    expect(ops.length).toBeGreaterThan(20);
    for (const o of ops) {
      const r = await s.call(read, o.method, fill(o.path, "other"));
      expect([o.method, o.path, r.status, r.data?.error?.message]).toEqual([o.method, o.path, 404, 'No workspace "other" for you.']);
    }
  });

  test("one that only reads can't write: 403 with a hint, for every operation that writes", async () => {
    const writes = OPERATIONS.filter((o) => typeof o.access === "object" && o.access.workspace === "editor");
    expect(writes.map((o) => `${o.method} ${o.path}`)).toContain("POST /workspaces/{workspace}/changes");
    for (const o of writes) {
      const r = await s.call(read, o.method, fill(o.path, "team"));
      expect([o.method, o.path, r.status, r.data.error.code]).toEqual([o.method, o.path, 403, "token_scope"]);
      expect(r.data.error.hint).toBe("Make one that can also write: fontego account tokens create NAME --workspaces team --write");
    }
  });

  test("no token manages a workspace, even one of its admin's that writes", async () => {
    const manages = OPERATIONS.filter((o) => typeof o.access === "object" && o.access.workspace === "admin");
    expect(manages.length).toBeGreaterThan(5);
    for (const t of [read, write]) {
      for (const o of manages) {
        const r = await s.call(t, o.method, fill(o.path, "team"));
        expect([o.method, o.path, r.status, r.data.error.code]).toEqual([o.method, o.path, 403, "token_not_allowed"]);
      }
    }
  });

  test("no token administers the server, nor uses an account: a server admin's neither", async () => {
    const closed = OPERATIONS.filter((o) => o.access === "serverAdmin" || o.access === "session");
    expect(closed.length).toBeGreaterThan(30);
    for (const o of closed) {
      const r = await s.call(adminsToken, o.method, fill(o.path, "team"));
      expect([o.method, o.path, r.status, r.data.error.code]).toEqual([o.method, o.path, 403, "token_not_allowed"]);
      expect(r.data.error.hint).toContain("fontego login http");
    }
  });

  test("what isn't of one workspace it may read, narrowed to its scope", async () => {
    const open = OPERATIONS.filter((o) => o.access === "user" && o.method === "GET" && o.path !== "/events");
    for (const o of open) {
      const r = await s.call(read, o.method, fill(o.path, "team"));
      expect([o.path, r.status === 401 || r.data?.error?.code === "token_not_allowed"]).toEqual([o.path, false]);
    }
  });

  test("it writes where it may, and the commit says which token", async () => {
    const r = await put(write, "team", "notes/from-ci.md", "built\n");
    expect(r.status).toBe(201);
    const id = s.ctx.tokens.list(ana.id).find((t) => t.hint === write.slice(0, 18))!.id;
    const commit = (await s.call(ana.token, "GET", "/v1/workspaces/team/history?path=notes/from-ci.md")).data.commits[0];
    expect(commit.trailers).toMatchObject({ Token: "test", "Token-Id": String(id), "User-Id": String(ana.id) });
    // ...but never a protected path, though its person is the workspace's admin
    const guarded = await put(write, "team", "AGENTS.md", "# Agents\n");
    expect([guarded.status, guarded.data.error.code]).toEqual([422, "path_protected"]);
    expect(guarded.data.error.hint).toContain("A token never writes a protected path");
    expect((await put(ana.token, "team", "AGENTS.md", "# Agents\n")).status).toBe(201);
  });

  test("a token written into a workspace is refused as a secret", async () => {
    const r = await put(ana.token, "team", "ci/env.sh", `export FONTEGO_TOKEN=${write}\n`);
    expect([r.status, r.data.error.code, r.data.error.message]).toEqual([422, "secret_content", "ci/env.sh seems to contain a Fontego token."]);
  });

  test("lists, the directory, categories, activity and presence show only what it reaches", async () => {
    await s.call(bo.token, "PUT", "/v1/workspaces/other/presence", { activity: "working" });
    await s.call(bo.token, "PUT", "/v1/workspaces/team/presence", { activity: "reading" });
    expect((await s.call(read, "GET", "/v1/workspaces")).data.workspaces.map((w: any) => [w.slug, w.role])).toEqual([["team", "reader"]]);
    expect((await s.call(write, "GET", "/v1/workspaces")).data.workspaces.map((w: any) => [w.slug, w.role])).toEqual([["team", "editor"]]);
    const people = (await s.call(read, "GET", "/v1/people")).data.people;
    expect(people.find((p: any) => p.email === "bo@example.org").workspaces.map((w: any) => w.slug)).toEqual(["team"]);
    expect(people.find((p: any) => p.email === "ana@example.org").workspaces.map((w: any) => w.slug)).toEqual(["team"]);
    expect((await s.call(read, "GET", `/v1/people/${bo.id}`)).data.workspaces.map((w: any) => w.slug)).toEqual(["team"]);
    expect((await s.call(read, "GET", "/v1/categories")).data.categories).toEqual([{ name: "Clients", workspaces: 1 }]);
    const activity = (await s.call(read, "GET", "/v1/activity")).data.commits;
    expect(new Set(activity.map((c: any) => c.workspace))).toEqual(new Set(["team"]));
    expect((await s.call(read, "GET", "/v1/activity?workspace=other")).status).toBe(404);
    const where = (here: any[]) => [...new Set(here.map((h) => h.workspace))];
    expect(where((await s.call(read, "GET", "/v1/presence")).data.here)).toEqual(["team"]);
    expect((await s.call(read, "GET", "/v1/presence?workspace=other")).status).toBe(404);
    // Without the token, its person sees both
    expect(where((await s.call(ana.token, "GET", "/v1/presence")).data.here)).toEqual(["other", "team"]);
  });

  test("its event stream carries only its workspaces, not even that another changed", async () => {
    const e = await openStream(s.url, read);
    await e.next("ready");
    expect((await openStream(s.url, read, "/v1/workspaces/other/events")).res.status).toBe(404);
    await put(s.adminToken, "other", "notes/secret.md", "x\n");
    await s.call(s.adminToken, "PATCH", "/v1/workspaces/other", { description: "changed" });
    await put(s.adminToken, "team", "notes/seen.md", "x\n");
    const seen = await e.next("commit", (c) => c.workspace === "team");
    expect(seen.changes).toEqual([{ status: "put", path: "notes/seen.md" }]);
    expect(e.got.some((g) => g.data.workspace === "other")).toBe(false);
    e.close();
  });

  test("never more than its person: out of a workspace, out of its token too, and back", async () => {
    expect((await s.call(s.adminToken, "DELETE", "/v1/workspaces/team/members/ana@example.org")).status).toBe(200);
    expect((await s.call(read, "GET", "/v1/workspaces/team")).status).toBe(404);
    expect((await s.call(read, "GET", "/v1/workspaces")).data.workspaces).toEqual([]);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/ana@example.org", { role: "admin" });
    expect((await s.call(read, "GET", "/v1/workspaces/team")).status).toBe(200);
    // A reader's token that "writes" still reads: it is the person who can't
    const bos = s.token(bo.id, { workspaces: ["team"], access: "write" });
    const r = await put(bos, "team", "notes/bo.md", "x\n");
    expect([r.status, r.data.error.code, r.data.error.message]).toEqual([403, "forbidden", 'You are reader in "team"; this needs editor.']);
  });

  test("a server admin's token is no server admin: only the workspaces they are a member of", async () => {
    await s.call(s.adminToken, "PUT", "/v1/workspaces/solo/members/ana@example.org", { role: "admin" });
    await s.call(ana.token, "DELETE", "/v1/workspaces/solo/members/admin@example.org");
    const me = (await s.call(adminsToken, "GET", "/v1/me")).data;
    expect(me.user).toMatchObject({ email: "admin@example.org", isAdmin: false });
    expect(me.credential).toMatchObject({ type: "token", scope: { workspaces: "all", access: "write" } });
    expect((await s.call(adminsToken, "GET", "/v1/workspaces")).data.workspaces.map((w: any) => w.slug)).toEqual(["other", "team"]);
    expect((await s.call(adminsToken, "GET", "/v1/workspaces/solo")).status).toBe(404);
    const people = (await s.call(adminsToken, "GET", "/v1/people")).data.people;
    expect(people[0]).not.toHaveProperty("status");
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/solo")).status).toBe(200);
  });
});

describe("a server admin's token, live", () => {
  // Solo has Ana alone since the test above: the server admin reads it, their token doesn't.
  test("its stream gets nothing of a workspace its person isn't in, and its lists' changes without the name", async () => {
    const t = s.token(adminId, { workspaces: "all", access: "write" });
    const e = await openStream(s.url, t);
    await e.next("ready");
    await put(ana.token, "solo", "notes/private.md", "x\n");
    await s.call(ana.token, "PUT", "/v1/workspaces/solo/presence", { activity: "working" });
    await s.call(ana.token, "PATCH", "/v1/workspaces/solo", { description: "Ana's alone" });
    await put(ana.token, "team", "notes/shared.md", "x\n");
    await e.next("commit", (c) => c.workspace === "team");
    // "Your workspaces changed": the session of the admin hears which, the token only that something did
    expect(e.got.some((g) => JSON.stringify(g.data).includes("solo"))).toBe(false);
    expect(e.got.filter((g) => g.type === "workspaces").map((g) => g.data.workspace)).toContain(null);
    expect((await s.call(t, "GET", "/v1/presence")).data.here.some((h: any) => h.workspace === "solo")).toBe(false);
    // A workspace stream of a workspace the admin leaves ends at the next beat
    const w = await openStream(s.url, t, "/v1/workspaces/team/events");
    await w.next("ready");
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/team/members/admin@example.org");
    s.ctx.live.streams.heartbeat();
    await w.waitEnded();
    await s.call(ana.token, "PUT", "/v1/workspaces/team/members/admin@example.org", { role: "admin" });
    e.close();
  });
});

describe("what it is asked for", () => {
  test("a workspace named \"all\" is that one; all of them is all: true, and never both", async () => {
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "all" })).status).toBe(201);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/all/members/ana@example.org", { role: "reader" });
    const named = (await make(ana.token, { name: "only all", workspaces: "all" })).data;
    expect(named.scope).toEqual({ workspaces: ["all"], access: "read" });
    expect((await s.call(named.token, "GET", "/v1/workspaces")).data.workspaces.map((w: any) => w.slug)).toEqual(["all"]);
    const both = await make(ana.token, { name: "x", workspaces: "team", all: true });
    expect([both.status, both.data.error.message]).toEqual([400, "body all: either some workspaces (--workspaces) or all of them (--all), not both."]);
  });

  test("fontego-server token create: the same rules on the server's machine; neither option is all, both is refused", async () => {
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/main.ts"), "token", "create", "ana@example.org", ...args, "--json"], {
        env: { ...process.env, FONTEGO_DATA_DIR: s.dir, FONTEGO_CONFIG: "" },
      });
    const both = run("--workspaces", "team", "--all");
    expect(both.exitCode).toBe(1);
    expect(both.stdout.toString() + both.stderr.toString()).toContain("not both");
    const some = JSON.parse(run("--workspaces", "team", "--name", "on the server").stdout.toString());
    expect(some).toMatchObject({ name: "on the server", scope: { workspaces: ["team"], access: "read" }, createdBy: null });
    expect(JSON.parse(run("--write", "--days", "10").stdout.toString()).scope).toEqual({ workspaces: "all", access: "write" });
    expect(run("--days", "400").exitCode).toBe(1);
  });
});

describe("its end", () => {
  test("every answer says when it ends; once ended it is 401 with how to make another, and no list has it", async () => {
    const t = s.ctx.tokens.issue(ana.id, { name: "short", all: true, expiresInDays: 3 }, ana.id);
    const r = await s.call(t.token, "GET", "/v1/workspaces");
    expect(r.res.headers.get(TOKEN_EXPIRES_HEADER)).toBe(t.expiresAt);
    expect((await s.call(t.token, "GET", "/v1/me/tokens")).res.headers.get(TOKEN_EXPIRES_HEADER)).toBe(t.expiresAt);
    expect((await s.call(ana.token, "GET", "/v1/workspaces")).res.headers.get(TOKEN_EXPIRES_HEADER)).toBeNull();

    s.ctx.db.run("UPDATE tokens SET expires_at = '2026-01-02T00:00:00.000Z' WHERE id = ?", [t.id]);
    const ended = await s.call(t.token, "GET", "/v1/workspaces");
    expect(ended.status).toBe(401);
    expect(ended.data.error).toEqual({
      code: "token_expired",
      message: "This token ended on 2026-01-02.",
      hint: "Make another in Your account in the web app, or with `fontego account tokens create` from a signed-in session.",
    });
    expect((await s.call(ana.token, "GET", "/v1/me/tokens")).data.tokens.some((x: any) => x.id === t.id)).toBe(false);
    expect((await s.call(s.adminToken, "GET", "/v1/admin/tokens")).data.tokens.some((x: any) => x.id === t.id)).toBe(false);
    expect((await s.call(ana.token, "DELETE", `/v1/me/tokens/${t.id}`)).status).toBe(404);
  });

  test("its last use is written at most once a minute", async () => {
    const t = s.ctx.tokens.issue(ana.id, { name: "busy", all: true }, ana.id);
    const used = () => (s.ctx.db.query("SELECT last_used_at AS at FROM tokens WHERE id = ?").get(t.id) as { at: string | null }).at;
    await s.call(t.token, "GET", "/v1/me");
    const first = used();
    expect(first).toBeString();
    await Bun.sleep(5);
    await s.call(t.token, "GET", "/v1/me");
    expect(used()).toBe(first);
    s.ctx.db.run("UPDATE tokens SET last_used_at = ? WHERE id = ?", [new Date(Date.now() - 61_000).toISOString(), t.id]);
    await s.call(t.token, "GET", "/v1/me");
    expect(Date.parse(used()!)).toBeGreaterThan(Date.now() - 5_000);
  });

  test("a week before it ends its person hears it, once; a token of a week or less never", async () => {
    const at = Date.now();
    const week = s.ctx.tokens.issue(bo.id, { name: "a week", all: true, expiresInDays: 7 }, bo.id);
    const long = s.ctx.tokens.issue(bo.id, { name: "Deploy", workspaces: ["other"], access: "write", expiresInDays: 30 }, bo.id);
    s.ctx.db.run("UPDATE tokens SET created_at = ?, expires_at = ? WHERE id = ?", [new Date(at - 25 * DAY).toISOString(), new Date(at + 5 * DAY).toISOString(), long.id]);
    const before = s.sent.length;
    expect(await s.ctx.tokenNotices.run(at)).toBe(1);
    expect(await s.ctx.tokenNotices.run(at)).toBe(0);
    expect(await s.ctx.tokenNotices.run(at + 3 * DAY)).toBe(0);
    const mail = s.sent.slice(before);
    expect(mail.map((m) => [m.to, m.subject])).toEqual([["bo@example.org", expect.stringContaining('Your token "Deploy" on Fontego ends on')]]);
    expect(mail[0]!.text).toContain('fontego account tokens create "Deploy" --workspaces other --write --days 90');
    expect(mail[0]!.text).toContain("/#/account");
    expect(week.id).toBeGreaterThan(0);
  });
});

describe("a notice SMTP couldn't take", () => {
  test("goes again on the next pass, and one that fails doesn't stop the others", async () => {
    const t = startTestServer({ smtp: { host: "127.0.0.1", port: 9, secure: false, from: "no-reply@example.org" } });
    try {
      const dee = t.person("dee@example.org");
      const at = Date.now();
      const tok = t.ctx.tokens.issue(dee.id, { name: "CI", all: true, expiresInDays: 30 }, dee.id);
      t.ctx.db.run("UPDATE tokens SET created_at = ?, expires_at = ? WHERE id = ?", [new Date(at - 25 * DAY).toISOString(), new Date(at + 5 * DAY).toISOString(), tok.id]);
      expect(await t.ctx.tokenNotices.run(at)).toBe(0);
      expect(t.ctx.db.query("SELECT notice_at FROM tokens WHERE id = ?").get(tok.id)).toEqual({ notice_at: null });
      expect(t.ctx.tokens.endingSoon(at).map((x) => x.id)).toEqual([tok.id]);
    } finally {
      t.stop();
    }
  });
});

describe("a server admin's view", () => {
  test("makes one for someone with the same rules, and they are told; everyone's, with who made it", async () => {
    const before = s.sent.length;
    const r = await s.call(s.adminToken, "POST", "/v1/admin/users/bo@example.org/tokens", { name: "Bo's sync", workspaces: "other", access: "write", expiresInDays: 30 });
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ user: { email: "bo@example.org" }, createdBy: { email: "admin@example.org" }, scope: { workspaces: ["other"], access: "write" } });
    const told = s.sent.slice(before);
    expect(told.map((m) => [m.to, m.subject])).toEqual([["bo@example.org", "A server admin made a token for you on Fontego"]]);
    expect(told[0]!.text).toContain(`fontego account tokens revoke ${r.data.id}`);
    expect(told[0]!.text).not.toContain(r.data.token);
    // Bo sees it among his, made by the admin; it works as him in "other"
    expect((await s.call(bo.token, "GET", "/v1/me/tokens")).data.tokens.find((t: any) => t.id === r.data.id).createdBy).toEqual({ email: "admin@example.org", name: "Admin" });
    expect((await put(r.data.token, "other", "notes/bo-sync.md", "x\n")).status).toBe(201);

    // Only workspaces of theirs; not for a disabled account
    expect((await s.call(s.adminToken, "POST", "/v1/admin/users/bo@example.org/tokens", { name: "x", workspaces: "solo" })).status).toBe(404);
    const dee = s.person("dee@example.org");
    await s.call(s.adminToken, "POST", "/v1/admin/users/dee@example.org/disable");
    const off = await s.call(s.adminToken, "POST", `/v1/admin/users/${dee.id}/tokens`, { name: "x", all: true });
    expect([off.status, off.data.error.code]).toEqual([409, "disabled"]);

    const all = (await s.call(s.adminToken, "GET", "/v1/admin/tokens")).data.tokens;
    expect(new Set(all.map((t: any) => t.user.email))).toEqual(new Set(["ana@example.org", "bo@example.org", "admin@example.org", "carl@example.org"]));
    expect((await s.call(s.adminToken, "GET", "/v1/admin/tokens?user=bo@example.org")).data.tokens.every((t: any) => t.user.email === "bo@example.org")).toBe(true);
    expect((await s.call(s.adminToken, "DELETE", `/v1/admin/tokens/${r.data.id}`)).data).toEqual({ revoked: r.data.id });
    expect((await s.call(r.data.token, "GET", "/v1/me")).status).toBe(401);
  });

  test("making and revoking one leave a row in the access log that names it", async () => {
    const t = (await make(ana.token, { name: "logged", all: true })).data;
    await s.call(ana.token, "DELETE", `/v1/me/tokens/${t.id}`);
    const rows = (await s.call(s.adminToken, "GET", "/v1/admin/audit?user=ana@example.org&limit=5")).data.entries;
    expect(rows.slice(0, 2).map((e: any) => [e.method, e.route, e.target, e.status])).toEqual([
      ["DELETE", "me/tokens/{id}", `token ${t.id}`, 200],
      ["POST", "me/tokens", `token ${t.id}`, 201],
    ]);
  });
});

describe("ids are never given twice", () => {
  test("of accounts, sessions, tokens and workspaces, though the one with the highest is gone", async () => {
    const gone = s.person("gone@example.org");
    const token = s.ctx.tokens.issue(gone.id, { name: "x", all: true }, gone.id);
    const sessionId = (s.ctx.db.query("SELECT MAX(id) AS id FROM sessions").get() as { id: number }).id;
    expect((await s.call(s.adminToken, "DELETE", `/v1/admin/users/${gone.id}`, { confirm: true })).status).toBe(200);
    const next = s.person("next@example.org");
    expect(next.id).toBe(gone.id + 1);
    const nextSession = (s.ctx.db.query("SELECT MAX(id) AS id FROM sessions").get() as { id: number }).id;
    expect(nextSession).toBe(sessionId + 1);
    expect(s.ctx.tokens.issue(next.id, { name: "x", all: true }, next.id).id).toBe(token.id + 1);

    // A token that named a workspace by id never reaches the next one with its name
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "temp" })).status).toBe(201);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/temp/members/ana@example.org", { role: "reader" });
    const first = s.ctx.workspaces.get("temp")!.id;
    const scoped = s.token(ana.id, { workspaces: ["temp"], access: "read" });
    expect((await s.call(scoped, "GET", "/v1/workspaces/temp")).status).toBe(200);
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/temp/archived");
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/temp", { confirm: "temp" })).status).toBe(200);
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "temp" })).status).toBe(201);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/temp/members/ana@example.org", { role: "reader" });
    expect(s.ctx.workspaces.get("temp")!.id).toBe(first + 1);
    expect((await s.call(scoped, "GET", "/v1/workspaces/temp")).status).toBe(404);
    expect((await s.call(scoped, "GET", "/v1/me")).data.credential.scope).toEqual({ workspaces: [], access: "read" });
  });
});

describe("a database from before", () => {
  const dir = tempDir("fontego-tokens-migration-");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("its tokens become their person's for a year, reaching everything; no id comes back", () => {
    const path = join(dir, "gate.db");
    const mine = MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE token_workspaces"));
    expect(mine).toBeGreaterThan(0);
    const old = new Database(path, { create: true });
    for (let v = 0; v < mine; v++) old.run(MIGRATIONS[v]!);
    old.run(`PRAGMA user_version = ${mine}`);
    old.run(`INSERT INTO users (id, email, name, is_admin, created_at) VALUES (1, 'ana@example.org', 'Ana', 1, '2026-01-01T00:00:00.000Z'),
      (2, 'bo@example.org', 'Bo', 0, '2026-01-01T00:00:00.000Z')`);
    old.run("INSERT INTO workspaces (id, slug, created_at) VALUES (1, 'notes', '2026-01-01T00:00:00.000Z'), (2, 'gone', '2026-01-01T00:00:00.000Z')");
    old.run(`INSERT INTO tokens (id, user_id, hash, label, kind, created_at) VALUES (1, 1, 'h1', 'laptop', 'person', '2026-02-01T00:00:00.000Z'),
      (2, 2, 'h2', 'nightly', 'agent', '2026-02-01T00:00:00.000Z'), (3, 2, 'h3', 'old', 'person', '2026-02-01T00:00:00.000Z')`);
    old.run("INSERT INTO sessions (id, user_id, kind, label, created_at, last_used_at, expires_at) VALUES (1, 1, 'web', 'Firefox', 'x', 'x', 'x'), (2, 2, 'cli', 'bo-laptop', 'x', 'x', 'x')");
    // What only the logs still name: a session, a token, and an account removed before
    old.run("INSERT INTO access_log (at, user_id, token_id, session_id, method, route, status) VALUES ('2026-03-01T00:00:00.000Z', 7, 9, 5, 'GET', 'me', 200)");
    // Removed: the one with the highest id of each
    old.run("DELETE FROM tokens WHERE id = 3");
    old.run("DELETE FROM sessions WHERE id = 2");
    old.run("DELETE FROM workspaces WHERE id = 2");
    old.close();

    const at = Date.now();
    const db = openDatabase(path);
    try {
      expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(MIGRATIONS.length);
      const tokens = db.query("SELECT id, user_id, label, access, all_workspaces, hint, created_by, expires_at FROM tokens ORDER BY id").all() as any[];
      expect(tokens.map(({ expires_at: _, ...t }) => t)).toEqual([
        { id: 1, user_id: 1, label: "laptop", access: "write", all_workspaces: 1, hint: null, created_by: null },
        { id: 2, user_id: 2, label: "nightly", access: "write", all_workspaces: 1, hint: null, created_by: null },
      ]);
      for (const t of tokens) expect(Math.abs(Date.parse(t.expires_at) - (at + 365 * DAY))).toBeLessThan(60_000);
      expect(db.query("SELECT name FROM pragma_table_info('tokens') WHERE name = 'kind'").get()).toBeNull();
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'user_ids'").get()).toBeNull();
      expect(db.query("SELECT name, last FROM ids ORDER BY name").all()).toEqual([
        { name: "apps", last: 0 },
        { name: "conversations", last: 0 },
        { name: "sessions", last: 5 },
        { name: "tokens", last: 9 },
        { name: "users", last: 7 },
        { name: "workspaces", last: 1 },
      ]);
      expect(new Users(db).create("new@example.org", "").id).toBe(8);
      // The triggers keep it up, whoever inserts
      db.run("INSERT INTO workspaces (id, slug, created_at) VALUES (40, 'far', 'x')");
      db.run("DELETE FROM workspaces WHERE id = 40");
      expect(db.query("SELECT last FROM ids WHERE name = 'workspaces'").get()).toEqual({ last: 40 });
    } finally {
      db.close();
    }
  });
});
