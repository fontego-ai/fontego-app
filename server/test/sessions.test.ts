// Sessions with a lifetime, and the CLI signing in through the browser with OAuth: an authorization code with PKCE
// and a loopback redirect, or the device flow; refresh tokens that change on every use; reuse that closes the session.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { startTestServer, type TestServer } from "./helpers.ts";

const GOOD = "correct horse battery staple";
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0]!;
const verifier = () => randomBytes(32).toString("base64url");
const challenge = (v: string) => createHash("sha256").update(v).digest("base64url");
const REDIRECT = "http://127.0.0.1:53682/callback";

let s: TestServer;
let cookie = "";

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(s.url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  return { res, status: res.status, data: text ? JSON.parse(text) : null };
}
const asBrowser = { "x-requested-with": "fontego-web" };
const browser = () => ({ cookie, ...asBrowser });
const form = (body: Record<string, string>) =>
  fetch(`${s.url}/v1/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) }).then(
    async (r) => ({ status: r.status, data: (await r.json()) as any }),
  );
const me = (token: string) => s.call(token, "GET", "/v1/me");

/** The browser half of the CLI's login: approve, and read the code from where the browser is sent back. */
async function approve(v: string, state = "xyz") {
  const r = await post(
    "/v1/oauth/authorize",
    { client_id: "fontego-cli", redirect_uri: REDIRECT, code_challenge: challenge(v), code_challenge_method: "S256", state, machine: "ana-laptop", approve: true },
    browser(),
  );
  return { ...r, url: r.data?.redirect ? new URL(r.data.redirect) : null };
}

beforeAll(async () => {
  s = startTestServer();
  const link = (await s.call(s.adminToken, "POST", "/v1/admin/users/invitations", { email: "ana@example.org", name: "Ana" })).data.delivery.link;
  const signed = await post(`/v1/links/${/#\/link\/(\S+)/.exec(link)![1]}`, { password: GOOD }, { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0" });
  cookie = cookieOf(signed.res);
});
afterAll(() => s.stop());

describe("web sessions", () => {
  test("a browser's session has a name, an end, and closes on sign-out", async () => {
    const m = await fetch(`${s.url}/v1/me`, { headers: { cookie } }).then((r) => r.json() as Promise<any>);
    expect(m.credential).toMatchObject({ type: "session", kind: "web", label: "Firefox on Linux" });
    const days = (new Date(m.credential.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(30); // unused for 30 days comes before the 90-day maximum

    const other = cookieOf((await post("/v1/session", { email: "ana@example.org", password: GOOD })).res);
    await fetch(`${s.url}/v1/session`, { method: "DELETE", headers: { cookie: other } });
    expect((await fetch(`${s.url}/v1/me`, { headers: { cookie: other } })).status).toBe(401);
    expect((await fetch(`${s.url}/v1/me`, { headers: { cookie } })).status).toBe(200);
  });

  test("a session unused for too long, or past its maximum, ends", async () => {
    const a = cookieOf((await post("/v1/session", { email: "ana@example.org", password: GOOD })).res);
    const b = cookieOf((await post("/v1/session", { email: "ana@example.org", password: GOOD })).res);
    const [idA, idB] = await Promise.all([a, b].map(async (c) => ((await fetch(`${s.url}/v1/me`, { headers: { cookie: c } }).then((r) => r.json())) as any).credential.id));
    const long = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
    s.ctx.db.query("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(long(31), idA);
    s.ctx.db.query("UPDATE sessions SET expires_at = ? WHERE id = ?").run(long(1), idB);
    expect((await fetch(`${s.url}/v1/me`, { headers: { cookie: a } })).status).toBe(401);
    expect((await fetch(`${s.url}/v1/me`, { headers: { cookie: b } })).status).toBe(401);
  });

  test("a link from fontego open never swaps whose browser it is without asking (2026-11-28)", async () => {
    // Before, another site could send a signed-in browser to #/login?code=… with a code its author made for themselves,
    // and the browser was silently theirs: what the person did next landed in the author's account.
    const bob = s.person("bob@example.org", "Bob");
    const codeOf = async (token: string) => (await s.call(token, "POST", "/v1/session/code")).data.code as string;
    const whoIs = async (c: string) => ((await fetch(`${s.url}/v1/me`, { headers: { cookie: c } }).then((r) => r.json())) as any).user.email;

    const bobs = await codeOf(bob.token);
    const asked = await post("/v1/session", { code: bobs }, { cookie });
    expect([asked.status, asked.data.error.code]).toEqual([409, "other_account"]);
    expect(asked.data.error.details).toEqual({ signedIn: { email: "ana@example.org", name: "Ana" }, code: { email: "bob@example.org", name: "Bob" } });
    expect(asked.res.headers.get("set-cookie")).toBeNull();
    expect(await whoIs(cookie)).toBe("ana@example.org");
    // The code wasn't spent: the person chooses to switch
    const switched = await post("/v1/session", { code: bobs, switchAccount: true }, { cookie });
    expect(switched.status).toBe(200);
    expect(await whoIs(cookieOf(switched.res))).toBe("bob@example.org");

    // Their own code, or a browser signed in as nobody, asks nothing
    const anaId = s.ctx.users.byEmail("ana@example.org")!.id;
    const own = await post("/v1/session", { code: await codeOf(s.ctx.sessions.openCli(anaId, "laptop").tokens.accessToken) }, { cookie });
    expect(own.status).toBe(200);
    const fresh = await post("/v1/session", { code: await codeOf(bob.token) });
    expect(fresh.status).toBe(200);

    // A code made just before its person was disabled opens nothing, then or once they are enabled again
    const late = await codeOf(bob.token);
    expect((await s.call(s.adminToken, "POST", "/v1/admin/users/bob@example.org/disable")).status).toBe(200);
    expect((await post("/v1/session", { code: late })).status).toBe(401);
    expect((await s.call(s.adminToken, "POST", "/v1/admin/users/bob@example.org/enable")).status).toBe(200);
    expect((await post("/v1/session", { code: late })).status).toBe(401);
  });

  test("the server says how long its sessions last and where the CLI signs in", async () => {
    const info = (await fetch(`${s.url}/v1/instance`).then((r) => r.json())) as any;
    expect(info).toMatchObject({ name: "Fontego", software: "fontego", sessions: { web: { idleDays: 30, maxDays: 90 }, cli: { idleDays: 30, maxDays: 90 } } });
    expect(info.oauth.clientId).toBe("fontego-cli");
    const page = await fetch(`${s.url}/oauth/authorize?client_id=fontego-cli&state=1`, { redirect: "manual" });
    expect([page.status, page.headers.get("location")]).toEqual([302, "/#/authorize?client_id=fontego-cli&state=1"]);
  });
});

describe("the CLI signs in through the browser", () => {
  test("authorization code with PKCE: approved in the browser, swapped for a CLI session", async () => {
    const v = verifier();
    const r = await approve(v);
    expect(r.status).toBe(200);
    expect(r.url!.origin + r.url!.pathname).toBe(REDIRECT);
    expect(r.url!.searchParams.get("state")).toBe("xyz");
    // Who issued it (RFC 9207), as for every client
    expect(r.url!.searchParams.get("iss")).toBe(new URL(s.ctx.config.publicUrl).origin);
    const code = r.url!.searchParams.get("code")!;

    expect((await form({ grant_type: "authorization_code", code, code_verifier: verifier(), redirect_uri: REDIRECT, client_id: "fontego-cli" })).data.error).toBe("invalid_grant");
    const t = await form({ grant_type: "authorization_code", code, code_verifier: v, redirect_uri: REDIRECT, client_id: "fontego-cli" });
    // The wrong verifier above didn't spend the code: only a successful swap does.
    expect(t.status).toBe(200);
    expect(t.data).toMatchObject({ token_type: "Bearer", expires_in: 3600, session: { email: "ana@example.org" } });
    expect(t.data.access_token).toStartWith("fontego_at_");
    expect(t.data.refresh_token).toStartWith("fontego_rt_");
    expect((await me(t.data.access_token)).data.credential).toMatchObject({ type: "session", kind: "cli", label: "ana-laptop" });
    // Used again: someone else has the code, so the session it gave closes too (RFC 6749 §4.1.2)
    expect((await form({ grant_type: "authorization_code", code, code_verifier: v, redirect_uri: REDIRECT, client_id: "fontego-cli" })).data.error).toBe("invalid_grant");
    expect((await me(t.data.access_token)).status).toBe(401);
    expect((await form({ grant_type: "refresh_token", refresh_token: t.data.refresh_token })).data.error).toBe("invalid_grant");
  });

  test("only a signed-in browser approves, and only back to the CLI on this machine", async () => {
    const v = verifier();
    const base = { client_id: "fontego-cli", redirect_uri: REDIRECT, code_challenge: challenge(v), code_challenge_method: "S256", approve: true };
    expect((await post("/v1/oauth/authorize", base, { authorization: `Bearer ${s.adminToken}` })).status).toBe(403);
    expect((await post("/v1/oauth/authorize", { ...base, redirect_uri: "https://evil.example.org/cb" }, browser())).status).toBe(400);
    expect((await post("/v1/oauth/authorize", { ...base, code_challenge_method: "plain" }, browser())).status).toBe(400);
    // A client this server doesn't know: the page says so, and nothing goes back to it
    const unknown = await post("/v1/oauth/authorize", { ...base, client_id: "someone-else" }, browser());
    expect([unknown.status, unknown.data.error.code]).toEqual([400, "invalid_client"]);
    expect(unknown.data.error.details).toBeUndefined();
    const denied = await post("/v1/oauth/authorize", { ...base, approve: false, state: "s" }, browser());
    expect(new URL(denied.data.redirect).searchParams.get("error")).toBe("access_denied");
  });

  test("refresh tokens change on every use; using an old one closes the session", async () => {
    const v = verifier();
    const code = (await approve(v)).url!.searchParams.get("code")!;
    const first = (await form({ grant_type: "authorization_code", code, code_verifier: v, redirect_uri: REDIRECT, client_id: "fontego-cli" })).data;
    const second = (await form({ grant_type: "refresh_token", refresh_token: first.refresh_token })).data;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await me(second.access_token)).status).toBe(200);
    const third = (await form({ grant_type: "refresh_token", refresh_token: second.refresh_token })).data;

    // The first again, once the chain went on from what it gave: someone else has a copy
    const replay = await form({ grant_type: "refresh_token", refresh_token: first.refresh_token });
    expect(replay.data.error).toBe("invalid_grant");
    expect((await me(third.access_token)).status).toBe(401);
    expect((await form({ grant_type: "refresh_token", refresh_token: third.refresh_token })).data.error).toBe("invalid_grant");
  });

  test("a client that asks twice for one refresh token, at once or after a lost answer, gets the same answer again", async () => {
    const v = verifier();
    const code = (await approve(v)).url!.searchParams.get("code")!;
    const first = (await form({ grant_type: "authorization_code", code, code_verifier: v, redirect_uri: REDIRECT, client_id: "fontego-cli" })).data;
    const [a, b] = await Promise.all([1, 2].map(() => form({ grant_type: "refresh_token", refresh_token: first.refresh_token })));
    // A retry, not a second chain: the very same pair
    expect([a!.status, b!.status]).toEqual([200, 200]);
    expect([b!.data.access_token, b!.data.refresh_token]).toEqual([a!.data.access_token, a!.data.refresh_token]);
    const next = (await form({ grant_type: "refresh_token", refresh_token: a!.data.refresh_token })).data;
    expect((await me(next.access_token)).status).toBe(200);
    // Once the chain went on, the first one again is a copy: the session closes
    expect((await form({ grant_type: "refresh_token", refresh_token: first.refresh_token })).data.error).toBe("invalid_grant");
    expect((await me(next.access_token)).status).toBe(401);
  });

  test("a refresh token used again more than a minute later is a copy, even if nothing it gave was used", async () => {
    const v = verifier();
    const code = (await approve(v)).url!.searchParams.get("code")!;
    const first = (await form({ grant_type: "authorization_code", code, code_verifier: v, redirect_uri: REDIRECT, client_id: "fontego-cli" })).data;
    const second = (await form({ grant_type: "refresh_token", refresh_token: first.refresh_token })).data;
    s.ctx.db.query("UPDATE session_secrets SET used_at = ? WHERE used_at IS NOT NULL").run(new Date(Date.now() - 61_000).toISOString());
    expect((await form({ grant_type: "refresh_token", refresh_token: first.refresh_token })).data.error).toBe("invalid_grant");
    expect((await me(second.access_token)).status).toBe(401);
    // ...and its answer isn't kept any more; a session keeps one at most, the last
    expect(s.ctx.db.query("SELECT COUNT(*) AS n FROM session_secrets WHERE session_id = ? AND reply IS NOT NULL").get(second.session.id)).toEqual({ n: 0 });
    const counts = s.ctx.db.query("SELECT session_id, COUNT(*) AS n FROM session_secrets WHERE reply IS NOT NULL GROUP BY session_id HAVING n > 1").all();
    expect(counts).toEqual([]);
  });

  test("the device flow: a short code typed in a browser, the CLI asking until it's approved", async () => {
    const d = (await post("/v1/oauth/device", { client_id: "fontego-cli", machine: "build-server" })).data;
    expect(d.user_code).toMatch(/^[B-Z]{4}-[B-Z]{4}$/);
    expect(d.verification_uri_complete).toBe(`${d.verification_uri}?code=${d.user_code}`);
    const poll = () => form({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: d.device_code, client_id: "fontego-cli" });
    expect((await poll()).data.error).toBe("authorization_pending");
    expect((await poll()).data.error).toBe("slow_down");

    const typed = d.user_code.toLowerCase().replace("-", " ");
    expect((await s.call(s.adminToken, "GET", `/v1/oauth/device/${encodeURIComponent(typed)}`)).status).toBe(403); // a token is not a browser
    const info = await fetch(`${s.url}/v1/oauth/device/${encodeURIComponent(typed)}`, { headers: { cookie } }).then((r) => r.json());
    expect(info).toMatchObject({ machine: "build-server" });
    expect((await post(`/v1/oauth/device/${encodeURIComponent(typed)}`, { approve: true }, browser())).status).toBe(200);

    s.ctx.db.query("UPDATE oauth_grants SET polled_at = NULL").run();
    const t = await poll();
    expect(t.status).toBe(200);
    expect((await me(t.data.access_token)).data.credential.label).toBe("build-server");
    expect((await poll()).data.error).toBe("invalid_grant");
  });

  test("a refused device code says so", async () => {
    const d = (await post("/v1/oauth/device", { client_id: "fontego-cli" })).data;
    await post(`/v1/oauth/device/${d.user_code}`, { approve: false }, browser());
    const r = await form({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: d.device_code, client_id: "fontego-cli" });
    expect(r.data.error).toBe("access_denied");
  });

  test("signing out from the CLI closes its session", async () => {
    const v = verifier();
    const code = (await approve(v)).url!.searchParams.get("code")!;
    const t = (await form({ grant_type: "authorization_code", code, code_verifier: v, redirect_uri: REDIRECT, client_id: "fontego-cli" })).data;
    const r = await fetch(`${s.url}/v1/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: t.refresh_token }) });
    expect(r.status).toBe(200);
    expect((await me(t.access_token)).status).toBe(401);
    expect((await fetch(`${s.url}/v1/oauth/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "nope" }) })).status).toBe(200);
  });

  test("a new password signs out every browser and CLI of that person", async () => {
    const v = verifier();
    const code = (await approve(v)).url!.searchParams.get("code")!;
    const t = (await form({ grant_type: "authorization_code", code, code_verifier: v, redirect_uri: REDIRECT, client_id: "fontego-cli" })).data;
    await post("/v1/password-reset", { email: "ana@example.org" });
    const held = await (async () => {
      for (let i = 0; i < 100; i++) {
        const m = s.ctx.outbox.held().find((x) => x.kind === "password-reset");
        if (m) return m;
        await Bun.sleep(20);
      }
      throw new Error("no reset mail");
    })();
    await post(`/v1/links/${/#\/link\/(\S+)/.exec(held.link!)![1]}`, { password: "a brand new and long password" });
    expect((await me(t.access_token)).status).toBe(401);
    expect((await form({ grant_type: "refresh_token", refresh_token: t.refresh_token })).data.error).toBe("invalid_grant");
    expect((await fetch(`${s.url}/v1/me`, { headers: { cookie } })).status).toBe(401);
  });
});
