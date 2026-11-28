// The life of an account: invited, a password set through a one-time link, signing in, a forgotten password,
// disabled and enabled. Mail goes to a fake SMTP (or nowhere, and waits in the outbox).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startTestServer, type TestServer } from "./helpers.ts";

const GOOD = "correct horse battery staple";
const linkToken = (text: string) => /#\/link\/([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? null;
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0]!;

async function post(s: TestServer, path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(s.url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { res, status: res.status, data: (await res.json()) as any };
}

const signIn = (s: TestServer, email: string, password: string) => post(s, "/v1/session", { email, password });

async function until<T>(get: () => T | undefined, ms = 3000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = get();
    if (v !== undefined) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

describe("without SMTP", () => {
  let s: TestServer;
  beforeAll(() => {
    s = startTestServer();
  });
  afterAll(() => s.stop());

  test("an invitation waits in the outbox, with its link for the admin to pass on", async () => {
    const r = await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "ana@example.org", name: "Ana" });
    expect(r.status).toBe(201);
    expect(r.data.user).toMatchObject({ email: "ana@example.org", status: "invited", isAdmin: false });
    expect(r.data.delivery).toMatchObject({ status: "held", reason: "no SMTP is configured" });
    expect(linkToken(r.data.delivery.link)).toBeTruthy();
    const outbox = await s.call(s.adminToken, "GET", "/v1/admin/mail/outbox");
    expect(outbox.data.messages[0]).toMatchObject({ to: "ana@example.org", kind: "invitation", link: r.data.delivery.link });
  });

  test("only a server admin invites, and someone who already has an account can't be invited", async () => {
    const ana = s.person("someone@example.org");
    expect((await s.call(ana.token, "POST", "/v1/admin/users/invitations", { email: "x@example.org" })).status).toBe(403);
    await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "has@example.org" });
    const link = (await s.call(s.adminToken, "POST", "/v1/admin/users/has@example.org/invitation")).data.delivery.link;
    await post(s, `/v1/links/${linkToken(link)}`, { password: GOOD });
    const again = await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "has@example.org" });
    expect(again.status).toBe(409);
    expect(again.data.error.code).toBe("exists");
  });

  test("a link says what it is for, sets the password once and signs the browser in", async () => {
    const invited = await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "bea@example.org" });
    const token = linkToken(invited.data.delivery.link)!;
    const info = await fetch(`${s.url}/v1/links/${token}`).then((r) => r.json());
    expect(info).toMatchObject({ purpose: "invite", email: "bea@example.org", instance: "Fontego" });

    const short = await post(s, `/v1/links/${token}`, { password: "short" });
    expect(short.status).toBe(400);
    expect(short.data.error.message).toContain("8 characters");

    const used = await post(s, `/v1/links/${token}`, { password: GOOD, name: "Bea" });
    expect(used.status).toBe(200);
    expect(used.res.headers.get("set-cookie")).toContain("HttpOnly");
    const me = await fetch(`${s.url}/v1/me`, { headers: { cookie: cookieOf(used.res) } }).then((r) => r.json());
    expect((me as any).user).toMatchObject({ email: "bea@example.org", name: "Bea" });

    expect((await post(s, `/v1/links/${token}`, { password: GOOD })).data.error.code).toBe("invalid_link");
    expect((await fetch(`${s.url}/v1/links/${token}`)).status).toBe(404);
    const users = (await s.call(s.adminToken, "GET", "/v1/admin/users")).data.users;
    expect(users.find((u: any) => u.email === "bea@example.org").status).toBe("active");
  });

  test("a new invitation replaces the old one", async () => {
    const first = (await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "cai@example.org" })).data.delivery.link;
    const second = (await s.call(s.adminToken, "POST", "/v1/admin/users/cai@example.org/invitation")).data.delivery.link;
    expect((await fetch(`${s.url}/v1/links/${linkToken(first)}`)).status).toBe(404);
    expect((await fetch(`${s.url}/v1/links/${linkToken(second)}`)).status).toBe(200);
  });

  test("signing in: the same answer for a wrong password and an unknown address, and too many failures wait", async () => {
    const link = (await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "dan@example.org" })).data.delivery.link;
    await post(s, `/v1/links/${linkToken(link)}`, { password: GOOD });
    const ok = await signIn(s, "dan@example.org", GOOD);
    expect(ok.status).toBe(200);
    expect(ok.data.user.email).toBe("dan@example.org");
    const wrong = await signIn(s, "dan@example.org", "not the password at all");
    const unknown = await signIn(s, "nobody@example.org", "not the password at all");
    expect([wrong.status, unknown.status]).toEqual([401, 401]);
    expect(wrong.data.error).toEqual(unknown.data.error);
    for (let i = 0; i < 9; i++) await signIn(s, "dan@example.org", "still wrong, again and again");
    const blocked = await signIn(s, "dan@example.org", GOOD);
    expect(blocked.status).toBe(429);
    expect(blocked.data.error.code).toBe("too_many_attempts");
  });

  test("asking for a new password answers the same whether the address exists or not", async () => {
    const known = await post(s, "/v1/password-reset", { email: "bea@example.org" });
    const unknown = await post(s, "/v1/password-reset", { email: "ghost@example.org" });
    expect([known.status, unknown.status]).toEqual([202, 202]);
    expect(known.data).toEqual(unknown.data);
    const held = await until(() => s.ctx.outbox.held().find((m) => m.kind === "password-reset"));
    expect(held.to).toBe("bea@example.org");
    expect(s.ctx.outbox.held().some((m) => m.to === "ghost@example.org")).toBe(false);
  });

  test("asking for a new password doesn't cancel an invitation still waiting (2026-11-28)", async () => {
    // Anyone may ask; a new link replaced every earlier one, so the invitation stopped working
    const link = (await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "fay@example.org" })).data.delivery.link;
    expect((await post(s, "/v1/password-reset", { email: "fay@example.org" })).status).toBe(202);
    await Bun.sleep(100);
    expect((await fetch(`${s.url}/v1/links/${linkToken(link)}`)).status).toBe(200);
    expect(s.ctx.accounts.summary(s.ctx.users.byEmail("fay@example.org")!).status).toBe("invited");
    expect(s.ctx.outbox.held().some((m) => m.to === "fay@example.org" && m.kind === "password-reset")).toBe(false);
  });

  test("disabling closes every session and token at once; enabling lets them back in", async () => {
    const link = (await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "eve@example.org" })).data.delivery.link;
    const session = await post(s, `/v1/links/${linkToken(link)}`, { password: GOOD });
    const token = (await s.call(s.adminToken, "POST", "/v1/admin/users/eve@example.org/tokens", { name: "Eve's CI", all: true })).data.token;
    expect((await s.call(token, "GET", "/v1/me")).status).toBe(200);

    const off = await s.call(s.adminToken, "POST", "/v1/admin/users/eve@example.org/disable");
    expect(off.data.status).toBe("disabled");
    expect((await s.call(token, "GET", "/v1/me")).status).toBe(401);
    expect((await fetch(`${s.url}/v1/me`, { headers: { cookie: cookieOf(session.res) } })).status).toBe(401);
    expect((await signIn(s, "eve@example.org", GOOD)).status).toBe(401);

    expect((await s.call(s.adminToken, "POST", "/v1/admin/users/eve@example.org/enable")).data.status).toBe("active");
    expect((await signIn(s, "eve@example.org", GOOD)).status).toBe(200);
    expect((await s.call(token, "GET", "/v1/me")).status).toBe(401); // tokens stay closed: new ones are needed

    const self = await s.call(s.adminToken, "POST", "/v1/admin/users/admin@example.org/disable");
    expect(self.status).toBe(409);
  });
});

describe("with SMTP", () => {
  let s: TestServer;
  beforeAll(() => {
    s = startTestServer({ mail: true });
  });
  afterAll(() => s.stop());

  test("an invitation goes by mail, and the admin doesn't see its link", async () => {
    const r = await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "ana@example.org" });
    expect(r.data.delivery).toEqual({ status: "sent" });
    const mail = s.sent.at(-1)!;
    expect(mail).toMatchObject({ to: "ana@example.org", subject: "You're invited to Fontego" });
    expect(mail.text).toContain("Admin invited you to Fontego");
    expect(linkToken(mail.text)).toBeTruthy();
    expect((await s.call(s.adminToken, "GET", "/v1/admin/mail/outbox")).data.messages).toEqual([]);
  });

  test("a new password: a link by mail, the other browser sessions close, and a notice", async () => {
    await post(s, `/v1/links/${linkToken(s.sent.at(-1)!.text)}`, { password: GOOD });
    const before = await signIn(s, "ana@example.org", GOOD);
    const ci = s.token(s.ctx.users.byEmail("ana@example.org")!.id, { name: "CI" });

    expect((await post(s, "/v1/password-reset", { email: "ana@example.org" })).status).toBe(202);
    const reset = await until(() => s.sent.find((m) => m.subject.startsWith("Set a new password")));
    const changed = await post(s, `/v1/links/${linkToken(reset.text)}`, { password: "an entirely new and longer password" });
    expect(changed.status).toBe(200);

    expect((await fetch(`${s.url}/v1/me`, { headers: { cookie: cookieOf(before.res) } })).status).toBe(401);
    expect((await fetch(`${s.url}/v1/me`, { headers: { cookie: cookieOf(changed.res) } })).status).toBe(200);
    expect((await s.call(ci, "GET", "/v1/me")).status).toBe(200); // a token keeps working: it is for CI, not a sign-in
    expect((await signIn(s, "ana@example.org", GOOD)).status).toBe(401);
    await until(() => s.sent.find((m) => m.subject.includes("password was changed")));
  });
});

describe("when SMTP fails", () => {
  let s: TestServer;
  beforeAll(() => {
    s = startTestServer({ smtp: { host: "127.0.0.1", port: 9, secure: false, from: "no-reply@example.org" } });
  });
  afterAll(() => s.stop());

  test("the invitation waits in the outbox, and the admin gets the link to pass on", async () => {
    const r = await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "fay@example.org" });
    expect(r.data.delivery.status).toBe("held");
    expect(r.data.delivery.reason).toContain("sending failed");
    expect(linkToken(r.data.delivery.link)).toBeTruthy();
    expect((await s.call(s.adminToken, "GET", "/v1/admin/mail/outbox")).data.messages[0]).toMatchObject({ to: "fay@example.org", link: r.data.delivery.link });
  });
});

// The web keeps its own copy of the minimum, so as not to bundle zod: it has to say what the server checks.
test("the web asks for the same password length as the server", () => {
  const min = (file: string) => /const MIN_PASSWORD = (\d+);/.exec(readFileSync(join(import.meta.dir, "../..", file), "utf8"))?.[1];
  expect(min("web/src/main.ts")).toBe(min("core/src/schemas.ts"));
  expect(min("web/src/main.ts")).toBeDefined();
});
