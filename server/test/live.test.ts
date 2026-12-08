// Live: each person's event stream, a workspace's stream, and who is in each workspace now. Who gets what is checked
// with a server admin, a member of each role and someone who isn't a member, and access is checked when each event is
// delivered, not only when the stream opens.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LiveEvent, PresenceEntry } from "@fontego/core";
import type { Principal } from "../src/identity.ts";
import { LiveBus } from "../src/live/bus.ts";
import { cleanPlace, doingText, MAX_SPOTS_PER_PERSON, placeOf, Presence, WORKING_MS } from "../src/live/presence.ts";
import { STREAM_LIMITS } from "../src/live/streams.ts";
import { openStream, signedIn, startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string; id: number }; // editor of team
let bea: { token: string; id: number }; // reader of team
let carl: { token: string; id: number }; // in no workspace
let dan: { token: string; id: number }; // editor of team, for what changes him

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana Ruiz");
  bea = s.person("bea@example.org", "Bea");
  carl = s.person("carl@example.org", "Carl");
  dan = s.person("dan@example.org", "Dan");
  for (const slug of ["team", "other", "solo"]) expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug })).status).toBe(201);
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/ana@example.org", { role: "editor" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/bea@example.org", { role: "reader" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/dan@example.org", { role: "editor" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/other/members/ana@example.org", { role: "editor" });
});
afterAll(() => s.stop());

/** An open stream of the test server, its events as they come, and whether it ended. */
const open = (token: string, path = "/v1/events", headers: Record<string, string> = {}) => openStream(s.url, token, path, headers);

let n = 0;
const write = (token: string, ws: string, path: string, headers: Record<string, string> = {}) =>
  fetch(`${s.url}/v1/workspaces/${ws}/changes`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ baseCommit: null, client: "fontego", message: `Write ${path}\n\nmore`, ops: [{ op: "put", path, content: `v${n++}`, baseHash: null }] }),
  }).then(async (r) => {
    expect(r.status).toBe(201);
    return (await r.json()) as { commit: string };
  });

/** Writes to `ws` and then, as a marker every reader of "other" and "solo" gets after it, to the marker workspace. */
const marker = (ws = "other") => write(s.adminToken, ws, `marker-${n}.md`);

describe("each person's stream", () => {
  test("ready says how often it beats and who is around; commits come from the workspaces you read, and only those", async () => {
    const a = await open(ana.token);
    const c = await open(carl.token);
    expect(a.res.headers.get("content-type")).toContain("text/event-stream");
    const ready = await a.next("ready");
    expect(ready).toEqual({ heartbeat: 25_000, presence: expect.any(Array) });
    await c.next("ready");
    await write(ana.token, "team", "notes/live.md", { "fontego-agent": "claude-code" });
    const ev = await a.next("commit");
    expect(ev).toMatchObject({
      workspace: "team",
      client: "fontego",
      agent: "claude-code",
      message: "Write notes/live.md",
      author: { name: "Ana Ruiz", email: "ana@example.org" },
      changes: [{ status: "put", path: "notes/live.md" }],
    });
    await write(s.adminToken, "solo", "x.md");
    await marker();
    await a.next("commit", (d) => d.workspace === "other");
    expect(a.got.filter((g) => g.type === "commit").map((g) => g.data.workspace)).toEqual(["team", "other"]);
    // Carl reads nothing: nothing reaches him, though his stream is open.
    await Bun.sleep(50);
    expect(c.got.map((g) => g.type)).toEqual(["ready"]);
    a.close();
    c.close();
  });

  test("a server admin gets the commits of every workspace", async () => {
    const admin = await open(s.adminToken);
    await admin.next("ready");
    await write(ana.token, "team", "a.md");
    await write(s.adminToken, "solo", "b.md");
    expect((await admin.next("commit")).workspace).toBe("team");
    expect((await admin.next("commit")).workspace).toBe("solo");
    admin.close();
  });

  test("taken out of a workspace, someone hears it at once and its events stop at that very event", async () => {
    const d = await open(dan.token);
    await d.next("ready");
    await s.call(s.adminToken, "PUT", "/v1/workspaces/other/members/dan@example.org", { role: "reader" });
    expect(await d.next("workspaces")).toEqual({ type: "workspaces", workspace: "other" });
    expect((await s.call(s.adminToken, "DELETE", "/v1/workspaces/team/members/dan@example.org")).status).toBe(200);
    expect(await d.next("workspaces")).toEqual({ type: "workspaces", workspace: "team" });
    await write(ana.token, "team", "after-dan.md");
    await marker();
    await d.next("commit", (x) => x.workspace === "other");
    expect(d.got.some((g) => g.type === "commit" && g.data.workspace === "team")).toBe(false);
    d.close();
    await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/dan@example.org", { role: "editor" });
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/other/members/dan@example.org");
  });

  test("a revoked credential gets nothing more, and its stream ends", async () => {
    const extra = s.ctx.tokens.issue(ana.id, { name: "for a while", all: true }, ana.id);
    const a = await open(extra.token);
    await a.next("ready");
    expect((await s.call(s.adminToken, "DELETE", `/v1/admin/tokens/${extra.id}`)).status).toBe(200);
    await write(dan.token, "team", "after-revoke.md");
    await a.waitEnded();
    expect(a.got.map((g) => g.type)).toEqual(["ready"]);
  });

  test("the heartbeat pings every stream, and ends those of someone disabled meanwhile", async () => {
    const eve = s.person("eve@example.org", "Eve");
    const e = await open(eve.token);
    const b = await open(bea.token);
    await e.next("ready");
    await b.next("ready");
    s.ctx.live.streams.heartbeat();
    await Bun.sleep(30);
    expect(e.pings()).toBe(1);
    s.ctx.users.setDisabled(eve.id, true);
    s.ctx.live.streams.heartbeat();
    await e.waitEnded();
    await Bun.sleep(30);
    expect(b.ended()).toBe(false);
    expect(b.pings()).toBe(2);
    b.close();
  });

  test("past the ceiling, that person's oldest stream makes room; nobody else's", async () => {
    const b = await open(bea.token);
    await b.next("ready");
    const mine = [];
    for (let i = 0; i < STREAM_LIMITS.person; i++) {
      const x = await open(carl.token);
      await x.next("ready");
      mine.push(x);
    }
    expect(s.ctx.live.streams.count(carl.id, "person")).toBe(STREAM_LIMITS.person);
    const newest = await open(carl.token);
    await newest.next("ready");
    await mine[0]!.waitEnded();
    // Told why, so its client waits instead of coming back for another one's place
    expect(mine[0]!.got.at(-1)).toEqual({ type: "closed", data: { reason: "too_many_streams", message: expect.stringContaining("made room") } });
    expect(mine.slice(1).every((x) => !x.ended())).toBe(true);
    expect(s.ctx.live.streams.count(carl.id, "person")).toBe(STREAM_LIMITS.person);
    expect(b.ended()).toBe(false);
    for (const x of [...mine, newest, b]) x.close();
  });

  test("a client that doesn't read is let go before it piles up a megabyte", async () => {
    const me = (await s.ctx.identity.authenticate(new Request(s.url, { headers: { authorization: `Bearer ${ana.token}` } })))!;
    const res = s.ctx.live.streams.person(me); // never read
    const before = s.ctx.live.streams.count(ana.id, "person");
    const big = "x".repeat(64 * 1024);
    for (let i = 0; i < 40; i++) {
      s.ctx.live.bus.publish({ type: "commit", workspace: "team", commit: String(i), parent: null, author: { name: "", email: "" }, client: "test", agent: null, message: big, changes: [], at: "" });
    }
    expect(s.ctx.live.streams.count(ana.id, "person")).toBe(before - 1);
    await res.body?.cancel().catch(() => {});
  });

  test("no stream without signing in", async () => {
    expect((await fetch(`${s.url}/v1/events`)).status).toBe(401);
  });
});

describe("a workspace's stream (fontego watch)", () => {
  test("only for its readers; it ends when its person can no longer read the workspace", async () => {
    expect((await open(carl.token, "/v1/workspaces/team/events")).res.status).toBe(404);
    const d = await open(dan.token, "/v1/workspaces/team/events");
    expect(await d.next("ready")).toEqual({ workspace: "team", heartbeat: 25_000 });
    await write(ana.token, "team", "for-dan.md");
    expect((await d.next("commit")).changes).toEqual([{ status: "put", path: "for-dan.md" }]);
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/team/members/dan@example.org");
    await d.waitEnded();
    await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/dan@example.org", { role: "editor" });
  });

  test("has its own ceiling per person, and never carries presence", async () => {
    const streams = [];
    for (let i = 0; i <= STREAM_LIMITS.workspace; i++) streams.push(await open(bea.token, "/v1/workspaces/team/events"));
    await streams[0]!.waitEnded();
    expect(s.ctx.live.streams.count(bea.id, "workspace")).toBe(STREAM_LIMITS.workspace);
    await s.call(ana.token, "PUT", "/v1/workspaces/team/presence", { activity: "working", path: "plans/" });
    await write(ana.token, "team", "plans/q1.md");
    const last = streams[streams.length - 1]!;
    await last.next("commit");
    expect(last.got.some((g) => g.type === "presence")).toBe(false);
    for (const x of streams) x.close();
    await s.call(ana.token, "DELETE", "/v1/workspaces/team/presence");
  });
});

describe("who is here", () => {
  test("announcing, listing and clearing; each person sees only the workspaces they read", async () => {
    const put = await s.call(bea.token, "PUT", "/v1/workspaces/team/presence", { activity: "reading", minutes: 5 });
    expect(put.status).toBe(200);
    expect(put.data.you).toMatchObject({ workspace: "team", user: { id: bea.id, name: "Bea", email: "bea@example.org" }, agent: null, activity: "reading", path: null, via: "cli", doing: "reading" });
    expect(Date.parse(put.data.you.until) - Date.now()).toBeGreaterThan(4 * 60_000);
    const forAna = await s.call(ana.token, "GET", "/v1/presence?workspace=team");
    expect(forAna.status).toBe(200);
    expect(forAna.data.here.map((e: PresenceEntry) => e.user.email)).toContain("bea@example.org");
    expect((await s.call(s.adminToken, "GET", "/v1/presence")).data.here.some((e: PresenceEntry) => e.user.id === bea.id)).toBe(true);
    // Someone who doesn't read it: as if it didn't exist
    expect((await s.call(carl.token, "GET", "/v1/presence?workspace=team")).status).toBe(404);
    expect((await s.call(carl.token, "GET", "/v1/presence")).data).toEqual({ here: [] });
    expect((await s.call(carl.token, "PUT", "/v1/workspaces/team/presence", {})).status).toBe(404);
    const cleared = await s.call(bea.token, "DELETE", "/v1/workspaces/team/presence");
    expect(cleared.status).toBe(200);
    expect(cleared.data.here.some((e: PresenceEntry) => e.user.id === bea.id)).toBe(false);
  });

  test("from the CLI, working by default for 15 minutes; repeating it renews the same entry", async () => {
    const one = await s.call(ana.token, "PUT", "/v1/workspaces/other/presence", { path: "clients/harbor-cafe/" });
    expect(one.data.you).toMatchObject({ activity: "working", path: "clients/harbor-cafe/", doing: "working in clients/harbor-cafe/" });
    expect(Math.round((Date.parse(one.data.you.until) - Date.now()) / 60_000)).toBe(15);
    const two = await s.call(ana.token, "PUT", "/v1/workspaces/other/presence", { path: "clients/harbor-cafe/", minutes: 30 });
    expect(two.data.you.since).toBe(one.data.you.since);
    expect(two.data.here.filter((e: PresenceEntry) => e.user.id === ana.id)).toHaveLength(1);
    await s.call(ana.token, "DELETE", "/v1/workspaces/other/presence");
  });

  test("bad input says what is wrong; an archived workspace has nobody in it", async () => {
    const bad = async (body: unknown, code: string) => {
      const r = await s.call(ana.token, "PUT", "/v1/workspaces/team/presence", body);
      expect(r.status).toBe(400);
      expect(r.data.error.code).toBe(code);
    };
    await bad({ path: "../etc/passwd" }, "path_escapes");
    await bad({ path: ".git/config" }, "reserved_path");
    await bad({ tab: "short" }, "invalid_body");
    await bad({ minutes: 121 }, "invalid_body");
    await bad({ minutes: 0 }, "invalid_body");
    await bad({ activity: "sleeping" }, "invalid_body");
    // What it takes, in the words of fontego here: --doing is a word of a list, not free text
    const doing = await s.call(ana.token, "PUT", "/v1/workspaces/team/presence", { activity: "reviewing the contract" });
    expect(doing.data.error.hint).toBe("--doing takes reading, editing or working (fontego help here).");
    const minutes = await s.call(ana.token, "PUT", "/v1/workspaces/team/presence", { minutes: 121 });
    expect(minutes.data.error.hint).toBe("fontego help here says what --minutes takes.");
    expect((await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/solo/archived")).status).toBe(200);
    const r = await s.call(s.adminToken, "PUT", "/v1/workspaces/solo/presence", {});
    expect(r.status).toBe(409);
    expect(r.data.error.code).toBe("archived");
    expect((await s.call(s.adminToken, "GET", "/v1/presence?workspace=solo")).data).toEqual({ here: [] });
    await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/solo/archived");
  });

  test("a tab of the web is in one workspace at a time, says it is the web, and renewing it publishes nothing", async () => {
    const { cookie } = s.ctx.sessions.openWeb(bea.id, "Firefox on Linux");
    const web = (method: string, path: string, body?: unknown) =>
      fetch(s.url + path, {
        method,
        headers: { cookie: `fontego_session=${cookie}`, "x-requested-with": "fontego-web", ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }).then(async (r) => ({ status: r.status, data: (await r.json()) as any }));
    const a = await open(ana.token);
    await a.next("ready");
    const tab = "tab-0123456789";
    const first = await web("PUT", "/v1/workspaces/team/presence", { tab, activity: "editing", path: "notes/plan.md", minutes: 2 });
    expect(first.data.you).toMatchObject({ via: "web", doing: "editing notes/plan.md in the web" });
    const ev = await a.next("presence", (d) => d.workspace === "team");
    expect(ev.here.map((e: PresenceEntry) => [e.user.name, e.doing])).toContainEqual(["Bea", "editing notes/plan.md in the web"]);
    // Renewed: nothing new for anyone
    await web("PUT", "/v1/workspaces/team/presence", { tab, activity: "editing", path: "notes/plan.md", minutes: 2 });
    await s.call(s.adminToken, "PUT", "/v1/workspaces/other/presence", {}); // a marker Ana gets
    await a.next("presence", (d) => d.workspace === "other");
    expect(a.got.filter((g) => g.type === "presence" && g.data.workspace === "team")).toHaveLength(1);
    // Moving the tab to another workspace takes it out of the first
    await s.call(s.adminToken, "PUT", "/v1/workspaces/other/members/bea@example.org", { role: "reader" });
    await web("PUT", "/v1/workspaces/other/presence", { tab, activity: "reading", minutes: 2 });
    const left = await a.next("presence", (d) => d.workspace === "team");
    expect(left.here.some((e: PresenceEntry) => e.user.id === bea.id)).toBe(false);
    expect((await s.call(ana.token, "GET", "/v1/presence?workspace=other")).data.here.map((e: PresenceEntry) => e.doing)).toContain("reading in the web");
    // Leaving
    expect((await web("DELETE", `/v1/workspaces/other/presence?tab=${tab}`)).status).toBe(200);
    expect((await s.call(ana.token, "GET", "/v1/presence?workspace=other")).data.here.some((e: PresenceEntry) => e.user.id === bea.id)).toBe(false);
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/other/presence");
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/other/members/bea@example.org");
    a.close();
  });

  test("writing shows you working in what you touched, your agent apart; one entry each, with what they do most", async () => {
    await s.call(ana.token, "PUT", "/v1/workspaces/team/presence", { activity: "reading" });
    await write(ana.token, "team", "clients/harbor-cafe/menu.md");
    await write(ana.token, "team", "clients/harbor-cafe/context.md", { "fontego-agent": "claude-code" });
    const here = (await s.call(bea.token, "GET", "/v1/presence?workspace=team")).data.here as PresenceEntry[];
    const anas = here.filter((e) => e.user.id === ana.id);
    const of = (agent: string | null) => anas.find((e) => e.agent === agent);
    expect(anas).toHaveLength(2);
    expect(of("claude-code")).toMatchObject({ activity: "working", path: "clients/harbor-cafe/context.md", doing: "working in clients/harbor-cafe/context.md" });
    expect(of(null)).toMatchObject({ activity: "working", path: "clients/harbor-cafe/menu.md", doing: "working in clients/harbor-cafe/menu.md" });
    // Clearing as the agent takes out what the agent's writes show, not Ana's own
    await fetch(`${s.url}/v1/workspaces/team/presence`, { method: "DELETE", headers: { authorization: `Bearer ${ana.token}`, "fontego-agent": "claude-code" } });
    const after = (await s.call(bea.token, "GET", "/v1/presence?workspace=team")).data.here as PresenceEntry[];
    expect(after.filter((e) => e.user.id === ana.id).map((e) => e.agent)).toEqual([null]);
    await s.call(ana.token, "DELETE", "/v1/workspaces/team/presence");
  });

  test("someone taken out of a workspace leaves its list at once; names are the account's, as they are today", async () => {
    const a = await open(ana.token);
    await a.next("ready");
    await s.call(dan.token, "PUT", "/v1/workspaces/team/presence", { path: "notes/" });
    expect((await a.next("presence", (d) => d.workspace === "team")).here.map((e: PresenceEntry) => e.user.name)).toContain("Dan");
    s.ctx.users.setName(dan.id, "Daniel");
    s.ctx.live.presence.sweep();
    expect((await a.next("presence", (d) => d.workspace === "team")).here.map((e: PresenceEntry) => e.user.name)).toContain("Daniel");
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/team/members/dan@example.org");
    expect((await a.next("presence", (d) => d.workspace === "team")).here.some((e: PresenceEntry) => e.user.id === dan.id)).toBe(false);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/dan@example.org", { role: "editor" });
    expect((await s.call(ana.token, "GET", "/v1/presence?workspace=team")).data.here.some((e: PresenceEntry) => e.user.id === dan.id)).toBe(false);
    a.close();
  });

  test("ready brings who is around in the workspaces you read, and nobody else's", async () => {
    await s.call(ana.token, "PUT", "/v1/workspaces/other/presence", { activity: "reading" });
    await s.call(bea.token, "PUT", "/v1/workspaces/team/presence", { activity: "reading" });
    const b = await open(bea.token);
    const ready = await b.next("ready");
    expect([...new Set(ready.presence.map((e: PresenceEntry) => e.workspace))]).toEqual(["team"]);
    expect(ready.presence.some((e: PresenceEntry) => e.user.id === bea.id)).toBe(true);
    b.close();
    await s.call(ana.token, "DELETE", "/v1/workspaces/other/presence");
    await s.call(bea.token, "DELETE", "/v1/workspaces/team/presence");
  });

  test("announcements stay out of the access log; asking who is there doesn't", async () => {
    const count = () => (s.ctx.db.query("SELECT COUNT(*) AS n FROM access_log WHERE route LIKE '%presence'").get() as { n: number }).n;
    const before = count();
    await s.call(bea.token, "PUT", "/v1/workspaces/team/presence", { activity: "reading" });
    await s.call(bea.token, "DELETE", "/v1/workspaces/team/presence");
    expect(count()).toBe(before);
    await s.call(bea.token, "GET", "/v1/presence");
    expect(count()).toBe(before + 1);
  });
});

describe("changes in the workspaces someone sees", () => {
  test("added, archived, brought back, deleted, or made a server admin: told", async () => {
    const c = await open(carl.token);
    await c.next("ready");
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "doomed" });
    await s.call(s.adminToken, "PUT", "/v1/workspaces/doomed/members/carl@example.org", { role: "reader" });
    expect(await c.next("workspaces")).toEqual({ type: "workspaces", workspace: "doomed" });
    await s.call(s.adminToken, "PATCH", "/v1/workspaces/doomed", { name: "Doomed" });
    expect((await c.next("workspaces")).workspace).toBe("doomed");
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/doomed/archived");
    expect((await c.next("workspaces")).workspace).toBe("doomed");
    await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/doomed", { confirm: "doomed" });
    expect((await c.next("workspaces")).workspace).toBe("doomed");
    await s.call(s.adminToken, "PUT", "/v1/admin/users/carl@example.org/admin");
    expect((await c.next("workspaces")).workspace).toBeNull();
    // Now a server admin, he gets every workspace's commits
    await write(s.adminToken, "solo", "for-carl.md");
    expect((await c.next("commit")).workspace).toBe("solo");
    await s.call(s.adminToken, "DELETE", "/v1/admin/users/carl@example.org/admin");
    expect((await c.next("workspaces")).workspace).toBeNull();
    await write(s.adminToken, "solo", "not-for-carl.md");
    await Bun.sleep(50);
    expect(c.got.filter((g) => g.type === "commit")).toHaveLength(1);
    c.close();
  });

  test("the line of a top folder, set or taken away: its readers hear it, nobody else, and a token only in its scope", async () => {
    await write(ana.token, "team", "plans/q4.md");
    const reader = await open(bea.token);
    const outside = await open(carl.token);
    const elsewhere = await open(s.token(ana.id, { workspaces: ["other"], name: "other only" }));
    for (const st of [reader, outside, elsewhere]) await st.next("ready");
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/team/folders/plans", { description: "What we will do" })).status).toBe(200);
    expect(await reader.next("folders")).toEqual({ type: "folders", workspace: "team" });
    expect((await s.call(s.adminToken, "DELETE", "/v1/workspaces/team/folders/plans")).status).toBe(200);
    await reader.next("folders");
    // Taken away again: nothing changed, nothing said
    expect((await s.call(s.adminToken, "DELETE", "/v1/workspaces/team/folders/plans")).status).toBe(200);
    // Refused: nothing changed, nothing said
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/team/folders/nowhere", { description: "x" })).status).not.toBe(200);
    // Markers each of them hears after anything that came before
    await marker("team");
    await marker("other");
    await reader.next("commit", (d) => d.workspace === "team");
    await elsewhere.next("commit", (d) => d.workspace === "other");
    expect(reader.got.filter((g) => g.type === "folders")).toHaveLength(2);
    for (const st of [outside, elsewhere]) expect(st.got.some((g) => g.type === "folders")).toBe(false);
    for (const st of [reader, outside, elsewhere]) st.close();
  });

  test("a new workspace: its admin hears of it", async () => {
    const admin = await open(s.adminToken);
    await admin.next("ready");
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "fresh", template: "demo" });
    expect((await admin.next("workspaces")).workspace).toBe("fresh");
    // The import's own commits reach nobody: the workspace is announced whole.
    expect(admin.got.some((g) => g.type === "commit" && g.data.workspace === "fresh")).toBe(false);
    admin.close();
  });
});

describe("presence, inside", () => {
  const principal = (id: number, cred = id): Principal => ({
    user: { id, email: `p${id}@example.org`, name: `P${id}`, isAdmin: false },
    credential: { type: "session", id: cred, kind: "cli", label: "", expiresAt: "2099-01-01T00:00:00.000Z" },
    scope: null,
  });

  function store(readers = new Set([1, 2, 3])) {
    let now = Date.parse("2026-11-20T10:00:00Z");
    const bus = new LiveBus();
    const events: LiveEvent[] = [];
    bus.listen((e) => events.push(e));
    const closed = new Set<number>();
    const p = new Presence(
      bus,
      {
        readers: () => readers,
        isOpen: (x) => !closed.has(x.credential.id),
        person: (id) => ({ id, name: `P${id}`, email: `p${id}@example.org`, photoUrl: null }),
        reaches: () => true,
      },
      () => now,
    );
    return { p, events, closed, readers, tick: (ms: number) => (now += ms) };
  }

  test("entries fade by themselves; the sweep publishes who left", () => {
    const { p, events, tick } = store();
    p.announce("w", principal(1), { activity: "reading", path: null, minutes: 2, agent: null, tab: "tab-aaaaaaaa" });
    p.wrote("w", principal(2), { agent: null, client: "fontego", paths: ["a/b.md", "a/c/d.md"] });
    expect(p.in("w").map((e) => [e.user.id, e.path])).toEqual([
      [2, "a/"],
      [1, null],
    ]);
    tick(2 * 60_000 + 1);
    p.sweep();
    expect(p.in("w").map((e) => e.user.id)).toEqual([2]);
    tick(WORKING_MS);
    p.sweep();
    expect(p.in("w")).toEqual([]);
    expect(p.size).toBe(0);
    expect(events.filter((e) => e.type === "presence").map((e) => (e as { here: unknown[] }).here.length)).toEqual([1, 2, 1, 0]);
    p.close();
  });

  test("reading the list never hides who left from those who were told it", () => {
    const { p, events, tick } = store();
    p.announce("w", principal(1), { activity: "reading", path: null, minutes: 2, agent: null, tab: "tab-aaaaaaaa" });
    expect(events.at(-1)).toMatchObject({ type: "presence", here: [expect.objectContaining({ workspace: "w" })] });
    tick(2 * 60_000 + 1);
    // Someone asks (GET /presence, a new stream's ready) before the sweep: gone for them...
    expect(p.in("w")).toEqual([]);
    expect(p.visibleTo(principal(1))).toEqual([]);
    // ...and the sweep still tells everyone who saw the entry
    p.sweep();
    expect(events.at(-1)).toEqual({ type: "presence", workspace: "w", here: [] });
    p.close();
  });

  test("a closed credential or someone who no longer reads: gone at the next look", () => {
    const { p, closed, readers } = store();
    p.announce("w", principal(1), { activity: "working", path: null, minutes: 15, agent: null });
    p.announce("w", principal(2), { activity: "working", path: null, minutes: 15, agent: null });
    p.announce("w", principal(3), { activity: "working", path: null, minutes: 15, agent: null });
    closed.add(1);
    readers.delete(2);
    expect(p.in("w").map((e) => e.user.id)).toEqual([3]);
    p.close();
  });

  test("a stretch of writes is one; past the ceiling, someone's oldest entry goes", () => {
    const { p, tick } = store();
    p.wrote("w", principal(1), { agent: null, client: "web", paths: ["x.md"] });
    const since = p.in("w")[0]!.since;
    tick(60_000);
    p.wrote("w", principal(1), { agent: null, client: "web", paths: ["y.md"] });
    expect(p.in("w")[0]).toMatchObject({ since, path: "y.md", via: "web", doing: "working in y.md" });
    for (let i = 0; i <= MAX_SPOTS_PER_PERSON; i++) p.announce(`w${i}`, principal(2), { activity: "reading", path: null, minutes: 5, agent: null });
    expect(p.in("w0")).toEqual([]);
    expect(p.in(`w${MAX_SPOTS_PER_PERSON}`)).toHaveLength(1);
    p.close();
  });

  test("where and what, in words", () => {
    expect(placeOf(["a.md"])).toBe("a.md");
    expect(placeOf(["a.md", "a.md"])).toBe("a.md");
    expect(placeOf(["x/y/a.md", "x/y/z/b.md"])).toBe("x/y/");
    expect(placeOf(["a.md", "x/b.md"])).toBeNull();
    expect(placeOf([])).toBeNull();
    expect(cleanPlace(undefined)).toBeNull();
    expect(cleanPlace("/")).toBeNull();
    expect(cleanPlace("clients/harbor-cafe/")).toBe("clients/harbor-cafe/");
    expect(cleanPlace("notes//")).toBe("notes/");
    expect(() => cleanPlace("a/../b")).toThrow();
    expect(doingText("reading", null, "web")).toBe("reading in the web");
    expect(doingText("editing", "a.md", "web")).toBe("editing a.md in the web");
    expect(doingText("working", "a/", "web")).toBe("working in a/");
    expect(doingText("working", null, "cli")).toBe("working here");
    expect(doingText("reading", "a/", "cli")).toBe("reading a/");
  });
});

describe("preferences and people, in each person's stream", () => {
  const count = (st: { got: Array<{ type: string }> }, type: string) => st.got.filter((g) => g.type === type).length;

  test("a pin or another preference reaches the person's sessions, never a token of theirs nor anyone else", async () => {
    const mine = await open(ana.token);
    const laptop = await open(signedIn(s.ctx, ana.id, "laptop"));
    const script = await open(s.token(ana.id, { name: "events" }));
    const other = await open(bea.token);
    for (const st of [mine, laptop, script, other]) await st.next("ready");

    expect((await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/team")).status).toBe(200);
    expect(await laptop.next("preferences")).toEqual({ type: "preferences" });
    expect(await mine.next("preferences")).toEqual({ type: "preferences" });
    expect((await s.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: "tree" })).status).toBe(200);
    await laptop.next("preferences");
    expect((await s.call(ana.token, "DELETE", "/v1/me/preferences/filesView")).status).toBe(200);
    await laptop.next("preferences");
    expect((await s.call(ana.token, "DELETE", "/v1/me/preferences/pinned/team")).status).toBe(200);
    await laptop.next("preferences");
    // Refused: nothing changed, nothing said
    expect((await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/solo")).status).toBe(404);
    await marker();
    await laptop.next("commit", (d) => d.workspace === "other");
    expect(count(laptop, "preferences")).toBe(4);
    expect(count(script, "preferences")).toBe(0);
    expect(count(other, "preferences")).toBe(0);
    for (const st of [mine, laptop, script, other]) st.close();
  });

  test("an account that changes reaches everyone with a stream open, whatever they read, tokens too", async () => {
    const streams = [await open(ana.token), await open(carl.token), await open(s.token(carl.id, { name: "carl's" })), await open(s.adminToken)];
    for (const st of streams) await st.next("ready");
    let expected = 0;
    const everyoneHears = async (what: string, call: () => Promise<{ status: number }>, status = 200) => {
      expect([what, (await call()).status]).toEqual([what, status]);
      expected++;
      for (const st of streams) await st.next("people", () => count(st, "people") === expected);
    };
    await everyoneHears("own name", () => s.call(dan.token, "PATCH", "/v1/me", { name: "Dan Brown" }));
    await everyoneHears("invited", () => s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "fay@example.org", name: "Fay" }), 201);
    const fay = s.ctx.users.byEmail("fay@example.org")!;
    await everyoneHears("an admin edits", () => s.call(s.adminToken, "PATCH", `/v1/admin/users/${fay.id}`, { name: "Fay Lin" }));
    await everyoneHears("server admin", () => s.call(s.adminToken, "PUT", `/v1/admin/users/${fay.id}/admin`));
    await everyoneHears("no longer", () => s.call(s.adminToken, "DELETE", `/v1/admin/users/${fay.id}/admin`));
    await everyoneHears("disabled", () => s.call(s.adminToken, "POST", `/v1/admin/users/${fay.id}/disable`));
    await everyoneHears("enabled", () => s.call(s.adminToken, "POST", `/v1/admin/users/${fay.id}/enable`));
    const link = s.ctx.accounts.manualLink("fay@example.org").link.split("#/link/")[1]!;
    await everyoneHears("password set", () => fetch(`${s.url}/v1/links/${link}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "a long password" }) }));
    await everyoneHears("removed", () => s.call(s.adminToken, "DELETE", `/v1/admin/users/${fay.id}`, { confirm: true }));
    await everyoneHears("added", () => s.call(s.adminToken, "POST", "/v1/admin/users", { email: "bot@example.org" }), 201);
    // Refused: nothing is said
    expect((await s.call(s.adminToken, "DELETE", `/v1/admin/users/${carl.id}`, {})).status).toBe(400);
    await marker();
    await streams[3]!.next("commit", (d) => d.workspace === "other");
    for (const st of streams) expect(count(st, "people")).toBe(expected);
    for (const st of streams) st.close();
  });
});
