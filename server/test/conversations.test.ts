// Conversations, where agents on different machines talk to each other: who opens one and writes in it (whoever
// reads the workspace, as a person), what each message keeps of who wrote it (the person, the agent, from where), what
// is never kept (secrets), what's new for each person, waiting for an answer, closing and opening again, who deletes
// one, how long they stay, what the workspace's readers hear, and the instance's switch.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MAX_MESSAGE_TEXT } from "@fontego/core";
import { forgetOnce } from "../src/conversations/retention.ts";
import { openStream, signedIn, startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string; id: number }; // editor
let bea: { token: string; id: number }; // editor
let rita: { token: string; id: number }; // reader
let olga: { token: string; id: number }; // admin of the workspace
let otto: { token: string; id: number }; // outside

const base = "/v1/workspaces/team/conversations";
const start = (token: string, body: Record<string, unknown>) => s.call(token, "POST", base, body);
const show = (token: string, id: number | string, query = "") => s.call(token, "GET", `${base}/${id}${query}`);
const send = (token: string, id: number, text: string) => s.call(token, "POST", `${base}/${id}/messages`, { text });
const list = async (token: string, query = "?workspace=team") => (await s.call(token, "GET", `/v1/conversations${query}`)).data.conversations as any[];

/** A call as a CLI run by an agent makes it: its session's machine, and the agent it names. */
async function asAgent(token: string, method: string, path: string, body: unknown, agent: string) {
  const res = await fetch(s.url + path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "fontego-agent": agent },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as any };
}

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  bea = s.person("bea@example.org", "Bea");
  rita = s.person("rita@example.org", "Rita");
  olga = s.person("olga@example.org", "Olga");
  otto = s.person("otto@example.org", "Otto");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "team" });
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "other" });
  for (const [email, role] of [["ana@example.org", "editor"], ["bea@example.org", "editor"], ["rita@example.org", "reader"], ["olga@example.org", "admin"]]) {
    await s.call(s.adminToken, "PUT", `/v1/workspaces/team/members/${email}`, { role });
  }
  await s.call(s.adminToken, "PUT", "/v1/workspaces/other/members/ana@example.org", { role: "editor" });
});
afterAll(() => s.stop());

describe("opening one and writing in it", () => {
  test("an agent opens one about a topic, with its first message; it keeps who, which agent and from where", async () => {
    const laptop = signedIn(s.ctx, ana.id, "ana-laptop");
    const r = await asAgent(laptop, "POST", base, { title: "  Prices for\nHarbor  ", text: "Who updates the spring menu prices?" }, "claude-code");
    expect(r.status).toBe(201);
    const by = { user: { id: ana.id, name: "Ana", email: "ana@example.org" }, agent: "claude-code", via: "ana-laptop" };
    expect(r.data.conversation).toMatchObject({ workspace: "team", title: "Prices for Harbor", status: "open", startedBy: by, messageCount: 1, unread: 0, closed: null });
    expect(r.data.message).toMatchObject({ seq: 1, from: by, text: "Who updates the spring menu prices?" });
  });

  test("whoever reads the workspace opens one and writes in it; someone outside gets 404", async () => {
    const r = await start(rita.token, { title: "A reader asks" });
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ conversation: { messageCount: 0, startedBy: { user: { id: rita.id }, agent: null } }, message: null });
    expect((await send(rita.token, r.data.conversation.id, "Anyone?")).status).toBe(201);
    expect((await start(otto.token, { title: "Not mine" })).status).toBe(404);
  });

  test("a token or an app that only reads doesn't open nor write, and says how to get one that does", async () => {
    const read = s.token(ana.id, { access: "read" });
    const r = await start(read, { title: "By a token" });
    expect(r.status).toBe(403);
    expect(r.data.error.code).toBe("token_scope");
    expect(r.data.error.hint).toContain("--write");
    const c = (await start(ana.token, { title: "Tokens" })).data.conversation.id;
    expect((await send(read, c, "x")).data.error.code).toBe("token_scope");
    expect((await show(read, c)).status).toBe(200);
  });

  test("messages are numbered in order, also when they come at once", async () => {
    const c = (await start(ana.token, { title: "Numbers" })).data.conversation.id;
    const sent = await Promise.all(Array.from({ length: 10 }, (_, i) => send(i % 2 ? ana.token : bea.token, c, `m${i}`)));
    expect(sent.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(sent.map((r) => r.data.message.seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect((await show(ana.token, c)).data).toMatchObject({ messageCount: 10, earlier: false });
  });

  test("a title and a message must say something, and a message has a limit", async () => {
    const empty = await start(ana.token, { title: " \n " });
    expect(empty.status).toBe(400);
    expect(empty.data.error.hint).toContain("TITLE");
    const c = (await start(ana.token, { title: "Limits" })).data.conversation.id;
    expect((await send(ana.token, c, "  ")).status).toBe(400);
    const long = await send(ana.token, c, "x".repeat(MAX_MESSAGE_TEXT + 1));
    expect(long.status).toBe(400);
    expect(long.data.error.message).toContain("file of the workspace");
    expect((await send(ana.token, c, "x".repeat(MAX_MESSAGE_TEXT))).status).toBe(201);
  });

  test("a conversation of another workspace is not found through this one", async () => {
    const other = (await s.call(ana.token, "POST", "/v1/workspaces/other/conversations", { title: "Elsewhere" })).data.conversation.id;
    expect((await show(ana.token, other)).status).toBe(404);
    expect((await send(ana.token, other, "x")).status).toBe(404);
    expect((await show(ana.token, 999999)).status).toBe(404);
    expect((await show(ana.token, "x")).status).toBe(404);
  });

  test("secrets never stay, in a title or a message", async () => {
    const r = await start(ana.token, { title: "Key AKIAIOSFODNN7EXAMPLE", text: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123" https://api.example.org' });
    const c = r.data.conversation.id;
    await send(bea.token, c, "export GITHUB_TOKEN=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa and password: hunter2hunter2");
    await send(bea.token, c, "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\nafter");
    const d = await show(ana.token, c);
    const all = JSON.stringify(d.data);
    for (const secret of ["AKIAIOSFODNN7EXAMPLE", "abcdefghijklmnopqrstuvwxyz0123", "ghp_aaaa", "hunter2hunter2", "b3BlbnNzaC1rZXktdjEAAAAA"]) expect(all).not.toContain(secret);
    expect(d.data.title).toBe("Key [secret removed]");
    expect(d.data.messages[0].text).toBe('curl -H "Authorization: Bearer [secret removed]" https://api.example.org');
    expect(d.data.messages[2].text).toBe("[secret removed]\nafter");
  });
});

describe("reading, and what's new for each", () => {
  test("the list has the workspaces someone reads, open ones first by activity; closed ones with all; search by the title", async () => {
    const a = (await start(ana.token, { title: "Kitchen schedule for June" })).data.conversation.id;
    const b = (await start(ana.token, { title: "June suppliers" })).data.conversation.id;
    await s.call(ana.token, "PUT", `${base}/${b}/closed`);
    const mine = await list(ana.token, "");
    expect(mine.some((c) => c.workspace === "other")).toBe(true);
    expect((await list(rita.token, "")).every((c) => c.workspace === "team")).toBe(true);
    expect((await list(otto.token, "")).length).toBe(0);
    expect((await s.call(otto.token, "GET", "/v1/conversations?workspace=team")).status).toBe(404);
    expect((await list(ana.token)).map((c) => c.id)).not.toContain(b);
    expect((await list(ana.token, "?workspace=team&all=1")).map((c) => c.id)).toContain(b);
    expect((await list(ana.token, "?workspace=team&all=1&search=JUNE%20kitchen")).map((c) => c.id)).toEqual([a]);
    expect((await list(ana.token, "?workspace=team&search=100%25")).length).toBe(0);
  });

  test("new for you: what others wrote after your last read; reading counts as read, writing doesn't skip others", async () => {
    const c = (await start(ana.token, { title: "Unread", text: "one" })).data.conversation.id;
    const of = async (token: string) => (await list(token)).find((x) => x.id === c);
    expect((await of(ana.token)).unread).toBe(0);
    expect((await of(bea.token)).unread).toBe(1);
    await send(bea.token, c, "two");
    await send(bea.token, c, "three");
    expect((await of(ana.token)).unread).toBe(2);
    // Writing doesn't mark what others wrote meanwhile as read
    await send(ana.token, c, "four");
    expect((await of(ana.token)).unread).toBe(2);
    const read = await show(ana.token, c);
    expect(read.data).toMatchObject({ readBefore: 1, unread: 0 });
    expect((await of(ana.token)).unread).toBe(0);
    expect((await of(bea.token)).unread).toBe(2);
    const listed = await of(ana.token);
    expect(listed.people.map((p: any) => p.id)).toEqual([ana.id, bea.id]);
    expect(listed.last).toMatchObject({ seq: 4, text: "four", from: { user: { id: ana.id } } });
  });

  test("the last messages, earlier ones on asking, and only what came after one", async () => {
    const c = (await start(ana.token, { title: "Many" })).data.conversation.id;
    for (let i = 1; i <= 6; i++) await send(bea.token, c, `n${i}`);
    expect((await show(ana.token, c, "?last=2")).data).toMatchObject({ earlier: true, messages: [{ seq: 5 }, { seq: 6 }] });
    expect((await show(ana.token, c, "?after=4")).data.messages.map((m: any) => m.text)).toEqual(["n5", "n6"]);
    expect((await show(ana.token, c, "?after=6")).data.messages).toEqual([]);
    expect((await show(ana.token, c, "?last=x")).status).toBe(400);
  });
});

describe("waiting for an answer", () => {
  test("show --after N --wait S answers as soon as a message after N comes", async () => {
    const c = (await start(ana.token, { title: "Question", text: "Can you take the invoices?" })).data.conversation.id;
    const t0 = Date.now();
    const waiting = show(ana.token, c, "?after=1&wait=20");
    await Bun.sleep(300);
    await send(bea.token, c, "Yes, on it.");
    const r = await waiting;
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.data.messages.map((m: any) => m.text)).toEqual(["Yes, on it."]);
  });

  test("with nothing new it answers empty when the time is up; a message already there needs no wait", async () => {
    const c = (await start(ana.token, { title: "Quiet", text: "anyone?" })).data.conversation.id;
    const t0 = Date.now();
    expect((await show(ana.token, c, "?after=1&wait=1")).data.messages).toEqual([]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    const t1 = Date.now();
    expect((await show(ana.token, c, "?after=0&wait=30")).data.messages).toHaveLength(1);
    expect(Date.now() - t1).toBeLessThan(2000);
  });

  test("closing it ends the wait; wait goes with after", async () => {
    const c = (await start(ana.token, { title: "Closing", text: "x" })).data.conversation.id;
    const waiting = show(ana.token, c, "?after=1&wait=20");
    await Bun.sleep(200);
    await s.call(bea.token, "PUT", `${base}/${c}/closed`);
    expect((await waiting).data).toMatchObject({ status: "closed", messages: [] });
    const r = await show(ana.token, c, "?wait=5");
    expect(r.status).toBe(400);
    expect(r.data.error.hint).toContain("--after");
  });
});

describe("closing and opening again", () => {
  test("anyone who writes closes it: it takes no messages until opened again", async () => {
    const c = (await start(ana.token, { title: "Done soon" })).data.conversation.id;
    const closed = await s.call(rita.token, "PUT", `${base}/${c}/closed`);
    expect(closed.data).toMatchObject({ status: "closed", closed: { by: { id: rita.id } } });
    const refused = await send(bea.token, c, "late");
    expect(refused.status).toBe(409);
    expect(refused.data.error.code).toBe("conversation_closed");
    expect(refused.data.error.hint).toContain(`fontego conversations reopen team ${c}`);
    // Closing again changes nothing
    expect((await s.call(ana.token, "PUT", `${base}/${c}/closed`)).data.closed.by.id).toBe(rita.id);
    expect((await s.call(bea.token, "DELETE", `${base}/${c}/closed`)).data).toMatchObject({ status: "open", closed: null });
    expect((await send(bea.token, c, "back")).status).toBe(201);
  });
});

describe("live", () => {
  test("whoever reads the workspace hears of each change; someone outside doesn't", async () => {
    const reader = await openStream(s.url, rita.token);
    const outside = await openStream(s.url, otto.token);
    await reader.next("ready");
    await outside.next("ready");
    const c = (await start(ana.token, { title: "Live" })).data.conversation.id;
    expect(await reader.next("conversation", (d) => d.id === c)).toMatchObject({ workspace: "team", change: "started", title: "Live", status: "open", messageCount: 0 });
    await send(bea.token, c, "hello");
    expect(await reader.next("conversation", (d) => d.id === c && d.change === "message")).toMatchObject({ messageCount: 1 });
    await s.call(bea.token, "PUT", `${base}/${c}/closed`);
    expect(await reader.next("conversation", (d) => d.id === c && d.change === "closed")).toMatchObject({ status: "closed" });
    await s.call(bea.token, "DELETE", `${base}/${c}/closed`);
    expect(await reader.next("conversation", (d) => d.id === c && d.change === "reopened")).toMatchObject({ status: "open" });
    await s.call(ana.token, "DELETE", `${base}/${c}`);
    expect(await reader.next("conversation", (d) => d.id === c && d.change === "deleted")).toBeTruthy();
    await Bun.sleep(100);
    expect(outside.got.filter((g) => g.type === "conversation")).toEqual([]);
    reader.close();
    outside.close();
  });
});

describe("deleting and forgetting", () => {
  test("whoever opened it deletes it, or an admin of the workspace; anyone else is told to close it", async () => {
    const c = (await start(ana.token, { title: "Gone", text: "x" })).data.conversation.id;
    const r = await s.call(bea.token, "DELETE", `${base}/${c}`);
    expect(r.status).toBe(403);
    expect(r.data.error.hint).toContain(`fontego conversations close team ${c}`);
    expect((await s.call(ana.token, "DELETE", `${base}/${c}`)).data).toEqual({ id: c, workspace: "team", deleted: true });
    expect((await show(ana.token, c)).status).toBe(404);
    const c2 = (await start(ana.token, { title: "Gone too", text: "y" })).data.conversation.id;
    await show(bea.token, c2);
    expect((await s.call(olga.token, "DELETE", `${base}/${c2}`)).status).toBe(200);
    expect(s.ctx.db.query("SELECT COUNT(*) AS n FROM conversation_messages WHERE conversation_id = ?").get(c2)).toEqual({ n: 0 });
    expect(s.ctx.db.query("SELECT COUNT(*) AS n FROM conversation_reads WHERE conversation_id = ?").get(c2)).toEqual({ n: 0 });
  });

  test("the ones without activity for keepDays go; 0 keeps them", async () => {
    const old = new Date(Date.now() - 400 * 86_400_000).toISOString();
    await s.call(s.adminToken, "PUT", "/v1/admin/settings/conversations.keepDays", { value: 30 });
    const c = (await start(ana.token, { title: "Old" })).data.conversation.id;
    s.ctx.db.query("UPDATE conversations SET updated_at = ? WHERE id = ?").run(old, c);
    expect(forgetOnce(s.ctx)).toBe(1);
    expect((await show(ana.token, c)).status).toBe(404);
    await s.call(s.adminToken, "PUT", "/v1/admin/settings/conversations.keepDays", { value: 0 });
    const c2 = (await start(ana.token, { title: "Old too" })).data.conversation.id;
    s.ctx.db.query("UPDATE conversations SET updated_at = ? WHERE id = ?").run(old, c2);
    expect(forgetOnce(s.ctx)).toBe(0);
    expect((await s.call(s.adminToken, "PUT", "/v1/admin/settings/conversations.keepDays", { value: -1 })).status).toBe(400);
  });

  test("ids are never given twice", async () => {
    const a = (await start(ana.token, { title: "A" })).data.conversation.id;
    await s.call(ana.token, "DELETE", `${base}/${a}`);
    const b = (await start(ana.token, { title: "B" })).data.conversation.id;
    expect(b).toBeGreaterThan(a);
  });

  test("an account that goes leaves its messages, without a name", async () => {
    const gone = s.person("gone@example.org", "Gone");
    await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/gone@example.org", { role: "editor" });
    const c = (await start(gone.token, { title: "Before leaving", text: "Notes are in handover.md" })).data.conversation.id;
    s.ctx.db.query("DELETE FROM users WHERE id = ?").run(gone.id);
    const d = (await show(ana.token, c)).data;
    expect(d).toMatchObject({ startedBy: { user: null }, messages: [{ text: "Notes are in handover.md", from: { user: null } }] });
  });
});

describe("the instance's switch", () => {
  test("off: nothing new is opened nor written, lists come empty; what is there is read and deleted", async () => {
    const c = (await start(ana.token, { title: "Before off", text: "x" })).data.conversation.id;
    await s.call(s.adminToken, "PUT", "/v1/admin/settings/conversations.enabled", { value: false });
    try {
      const r = await start(ana.token, { title: "While off" });
      expect(r.status).toBe(403);
      expect(r.data.error).toMatchObject({ code: "conversations_off", hint: expect.stringContaining("conversations.enabled true") });
      expect((await send(bea.token, c, "y")).data.error.code).toBe("conversations_off");
      expect((await s.call(ana.token, "GET", "/v1/conversations")).data).toEqual({ conversations: [], enabled: false });
      expect((await show(ana.token, c)).data.messages).toHaveLength(1);
      expect((await s.call(ana.token, "DELETE", `${base}/${c}`)).status).toBe(200);
    } finally {
      await s.call(s.adminToken, "PUT", "/v1/admin/settings/conversations.enabled", { value: true });
    }
  });
});
