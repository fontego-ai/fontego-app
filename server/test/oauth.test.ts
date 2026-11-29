// Apps that connect through OAuth (MCP clients such as claude.ai): this server as their authorization server. Its
// metadata; the page's request, checked before anyone decides; the person's answer; the code swapped for tokens that
// work only on the MCP endpoint; renewal that rotates; and everything that must fail: another address back, a bad
// state, PKCE or resource, a code or a refresh token used twice, more than was asked, a client whose document doesn't
// hold. Then what an app reaches, for every operation there is, as a token's.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { renderOutput, type CommandOutput } from "@fontego/core";
import { createApi } from "../src/http/router.ts";
import type { Principal } from "../src/identity.ts";
import { MAX_LIVE_APPS } from "../src/oauth/apps.ts";
import { ClientFetchError, type FetchedDocument } from "../src/oauth/fetch-client.ts";
import { LOOKUPS_PER_PERSON } from "../src/oauth/clients.ts";
import { OPERATIONS } from "../src/operations.ts";
import { browserSession, startTestServer, type TestServer } from "./helpers.ts";

const CLIENT = "https://app.example.net/oauth/client.json";
const BACK = "https://app.example.net/callback";
const doc = (over: Record<string, unknown> = {}) => ({
  client_id: CLIENT,
  client_name: "Helper",
  client_uri: "https://app.example.net",
  redirect_uris: [BACK, "http://localhost/cb"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
  ...over,
});

/** The documents of the internet, as these tests have them; and how many times the server read each */
const documents = new Map<string, unknown>([[CLIENT, doc()]]);
const reads = new Map<string, number>();
async function fetchDocument(url: string): Promise<FetchedDocument> {
  reads.set(url, (reads.get(url) ?? 0) + 1);
  if (!documents.has(url)) throw new ClientFetchError("It answered 404, not the document.");
  return { body: JSON.stringify(documents.get(url)), maxAge: null };
}

let s: TestServer;
/** This server as clients know it: its public URL (the tests' server listens on another port) */
let issuer = "";
let resource = "";
let adminId: number;
let ana: { token: string; id: number }; // admin of team and other, not in solo
let bo: { token: string; id: number }; // reader of team
let cookie = "";
const DAY = 86_400_000;
const verifier = () => randomBytes(32).toString("base64url");
const challenge = (v: string) => createHash("sha256").update(v).digest("base64url");

beforeAll(async () => {
  s = startTestServer({ clientDocuments: fetchDocument });
  issuer = new URL(s.ctx.config.publicUrl).origin;
  resource = `${issuer}/mcp`;
  adminId = s.ctx.users.byEmail("admin@example.org")!.id;
  ana = s.person("ana@example.org", "Ana");
  bo = s.person("bo@example.org", "Bo");
  for (const slug of ["team", "other", "solo"]) expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug, category: "Clients" })).status).toBe(201);
  const role = (ws: string, email: string, r: string) => s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/members/${email}`, { role: r });
  await role("team", "ana@example.org", "admin");
  await role("other", "ana@example.org", "admin");
  await role("team", "bo@example.org", "reader");
  for (const ws of ["team", "other", "solo"]) expect((await s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/files/notes/start.md`, { content: `# ${ws}\n` })).status).toBe(201);
  cookie = (await browserSession(s.url, ana.token)).cookie;
});
afterAll(() => s.stop());

/** What an app sends the browser with, plus what a test changes */
const request = (v: string, over: Record<string, string | undefined> = {}) => {
  const q: Record<string, string> = {};
  const all = { response_type: "code", client_id: CLIENT, redirect_uri: BACK, code_challenge: challenge(v), code_challenge_method: "S256", state: "st-1", scope: "read write", resource, ...over };
  for (const [k, val] of Object.entries(all)) if (val !== undefined) q[k] = val;
  return q;
};
const asPerson = (c = cookie) => ({ cookie: c, "x-requested-with": "fontego-web" });
const ask = async (q: Record<string, string>, c = cookie) => {
  const res = await fetch(`${s.url}/v1/oauth/authorize?${new URLSearchParams(q)}`, { headers: { cookie: c } });
  return { status: res.status, data: (await res.json()) as any };
};
const answer = async (q: Record<string, string>, decision: Record<string, unknown>, headers: Record<string, string> = asPerson()) => {
  const res = await fetch(`${s.url}/v1/oauth/authorize`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ ...q, ...decision }) });
  const data = (await res.json()) as any;
  return { status: res.status, data, url: data?.redirect ? new URL(data.redirect) : null };
};
const token = (body: Record<string, string>) =>
  fetch(`${s.url}/v1/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) }).then(async (r) => ({
    status: r.status,
    data: (await r.json()) as any,
  }));
const swap = (code: string, v: string, over: Record<string, string> = {}) =>
  token({ grant_type: "authorization_code", code, code_verifier: v, redirect_uri: BACK, client_id: CLIENT, resource, ...over });
const renew = (refresh: string, over: Record<string, string> = {}) => token({ grant_type: "refresh_token", refresh_token: refresh, client_id: CLIENT, ...over });
/** Who an access token is on the MCP endpoint, where an app's tokens work */
const onMcp = (access: string) => s.ctx.identity.authenticate(new Request(`${s.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${access}` } }));

/** The whole dance: the person allows it with `decision`, and the app swaps the code. */
async function connect(decision: Record<string, unknown> = { workspaces: ["team"], access: "write" }, over: Record<string, string | undefined> = {}) {
  const v = verifier();
  const q = request(v, over);
  const a = await answer(q, { approve: true, ...decision });
  expect(a.status).toBe(200);
  const code = a.url!.searchParams.get("code")!;
  const t = await swap(code, v, over.redirect_uri ? { redirect_uri: over.redirect_uri } : {});
  expect(t.status).toBe(200);
  return { ...t.data, code, v };
}

describe("the authorization server's metadata", () => {
  test("at its well-known address, for anyone and from any origin, naming this server's endpoints", async () => {
    const res = await fetch(`${s.url}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const m = (await res.json()) as any;
    expect(m).toMatchObject({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/v1/oauth/token`,
      revocation_endpoint: `${issuer}/v1/oauth/revoke`,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["read", "write"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    // No dynamic registration: apps are known by their documents
    expect(m.registration_endpoint).toBeUndefined();
    expect((await fetch(`${s.url}/.well-known/openid-configuration`)).status).toBe(404);
    expect((await fetch(`${s.url}/.well-known/oauth-authorization-server`, { method: "POST" })).status).toBe(405);
  });
});

describe("an app connects", () => {
  test("the page sees who asks, where the answer goes and what it asks for, with the person's workspaces", async () => {
    const r = await ask(request(verifier()));
    expect(r.status).toBe(200);
    expect(r.data).toEqual({
      client: { id: CLIENT, name: "Helper", host: "app.example.net" },
      redirect: { uri: BACK, host: "app.example.net", loopback: false, sameHost: true },
      asks: "write",
      workspaces: [
        { slug: "other", name: "other" },
        { slug: "team", name: "team" },
      ],
      days: { default: 90, max: 365 },
    });
    // Asking for reading only is what the page offers then
    expect((await ask(request(verifier(), { scope: "read" }))).data.asks).toBe("read");
    // Nothing in particular, or only offline_access, is asking for what there is
    expect((await ask(request(verifier(), { scope: undefined }))).data.asks).toBe("write");
    expect((await ask(request(verifier(), { scope: "offline_access" }))).data.asks).toBe("write");
  });

  test("allowed: a code back where it asked, with its state and who issued it; swapped for tokens of the MCP endpoint", async () => {
    const v = verifier();
    const state = "s".repeat(1500);
    const a = await answer(request(v, { state }), { approve: true, workspaces: ["team"], access: "write", expiresInDays: 30 });
    expect(a.url!.origin + a.url!.pathname).toBe(BACK);
    expect(a.url!.searchParams.get("state")).toBe(state);
    expect(a.url!.searchParams.get("iss")).toBe(issuer);
    const t = await swap(a.url!.searchParams.get("code")!, v);
    expect(t.status).toBe(200);
    expect(t.data).toMatchObject({ token_type: "Bearer", scope: "read write" });
    expect(t.data.access_token).toStartWith("fontego_mcp_at_");
    expect(t.data.refresh_token).toStartWith("fontego_mcp_rt_");
    expect(t.data.expires_in).toBeGreaterThan(3590);
    expect(t.data.expires_in).toBeLessThanOrEqual(3600);

    const who = await onMcp(t.data.access_token);
    expect(who).toMatchObject({
      user: { id: ana.id, isAdmin: false },
      credential: { type: "app", label: "Helper", client: CLIENT, scope: { workspaces: ["team"], access: "write" } },
      scope: { workspaceIds: [s.ctx.workspaces.get("team")!.id], write: true },
    });
    expect(Date.parse(who!.credential.expiresAt) - Date.now()).toBeGreaterThan(30 * DAY - 60_000);
    // The MCP endpoint takes a client's token, never the web app's cookie
    expect(await s.ctx.identity.authenticate(new Request(`${s.url}/mcp`, { method: "POST", headers: { cookie } }))).toBeNull();
    // Only there: the API turns it away, and says why; a call that reached nothing isn't a use
    s.ctx.db.query("UPDATE apps SET last_used_at = NULL WHERE id = ?").run(who!.credential.id);
    const api = await s.call(t.data.access_token, "GET", "/v1/me");
    expect([api.status, api.data.error.code]).toEqual([401, "mcp_only"]);
    expect(api.data.error.message).toContain(`${resource}`);
    expect(s.ctx.apps.get(who!.credential.id)!.last_used_at).toBeNull();
  });

  test("the refresh token rotates; an old one used once the chain went on disconnects the app", async () => {
    const c = await connect();
    const second = await renew(c.refresh_token);
    expect(second.status).toBe(200);
    expect(second.data.refresh_token).not.toBe(c.refresh_token);
    expect(second.data.scope).toBe("read write");
    expect(await onMcp(second.data.access_token)).not.toBeNull();
    const third = await renew(second.data.refresh_token);
    // Someone else had the first one
    expect((await renew(c.refresh_token)).data.error).toBe("invalid_grant");
    expect(await onMcp(third.data.access_token)).toBeNull();
    expect((await renew(third.data.refresh_token)).data.error).toBe("invalid_grant");
  });

  test("an app that asks twice at once for one refresh token gets the same answer twice, never a second chain", async () => {
    const c = await connect();
    const app = (await onMcp(c.access_token))!.credential.id;
    const accessTokens = () => (s.ctx.db.query("SELECT COUNT(*) AS n FROM app_secrets WHERE app_id = ? AND kind = 'access'").get(app) as { n: number }).n;
    const [a, b] = await Promise.all([renew(c.refresh_token), renew(c.refresh_token)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([b.data.access_token, b.data.refresh_token]).toEqual([a.data.access_token, a.data.refresh_token]);
    // However many times within the minute: the same tokens, no more of them
    const before = accessTokens();
    for (let i = 0; i < 5; i++) expect((await renew(c.refresh_token)).data.refresh_token).toBe(a.data.refresh_token);
    expect(accessTokens()).toBe(before);
    const next = await renew(a.data.refresh_token);
    expect(await onMcp(next.data.access_token)).not.toBeNull();
    // Once the chain went on, the first one again is a copy: the app is disconnected
    expect((await renew(c.refresh_token)).data.error).toBe("invalid_grant");
    expect(await onMcp(next.data.access_token)).toBeNull();
  });

  test("a stolen refresh token replayed within the minute can't start a chain of its own nor shut the app out", async () => {
    const c = await connect();
    const client = await renew(c.refresh_token); // the app renews: R1
    const thief = await renew(c.refresh_token); // someone replays R0 at once: the same R1, no second chain
    expect(thief.data.refresh_token).toBe(client.data.refresh_token);
    const thiefNext = await renew(thief.data.refresh_token); // the thief goes first with R1: R2
    const clientNext = await renew(client.data.refresh_token); // the app with R1, a moment later: the same R2, still in
    expect([clientNext.status, clientNext.data.refresh_token]).toEqual([200, thiefNext.data.refresh_token]);
    expect(await onMcp(clientNext.data.access_token)).not.toBeNull();
    // A minute on, one of them uses an old one: it is a copy, and the app is closed for both
    s.ctx.db.query("UPDATE app_secrets SET used_at = ? WHERE used_at IS NOT NULL").run(new Date(Date.now() - 61_000).toISOString());
    expect((await renew(client.data.refresh_token)).data.error).toBe("invalid_grant");
    expect(await onMcp(clientNext.data.access_token)).toBeNull();
  });

  test("a refresh token renews only its own app, for its own client, and never into more than it was given", async () => {
    const c = await connect();
    // Another client's attempt doesn't spend it: the app renews afterwards as if nothing happened
    expect((await renew(c.refresh_token, { client_id: "https://evil.example.net/client.json" })).data.error).toBe("invalid_grant");
    expect((await token({ grant_type: "refresh_token", refresh_token: c.refresh_token })).data.error).toBe("invalid_request");
    expect((await renew(c.refresh_token, { resource: "https://elsewhere.example.net/mcp" })).data.error).toBe("invalid_target");
    expect((await renew(c.refresh_token, { scope: "read admin" })).data.error).toBe("invalid_scope");
    const next = await renew(c.refresh_token, { resource: `${resource}/`, scope: "read write offline_access" });
    expect([next.status, next.data.scope]).toEqual([200, "read write"]);

    // Another scope than it was given isn't given on the way: neither more nor less
    expect((await renew(next.data.refresh_token, { scope: "read" })).data.error).toBe("invalid_scope");
    const reader = await connect({ workspaces: ["team"], access: "read" });
    const more = await renew(reader.refresh_token, { scope: "write" });
    expect([more.status, more.data.error]).toEqual([400, "invalid_scope"]);
    // ...and asking for more spent nothing either
    const same = await renew(reader.refresh_token, { scope: "read" });
    expect([same.status, same.data.scope]).toEqual([200, "read"]);
  });

  test("each parameter of a token request goes once: two resources are never judged by one", async () => {
    const c = await connect();
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: c.refresh_token, client_id: CLIENT });
    body.append("resource", "https://elsewhere.example.net/mcp");
    body.append("resource", resource);
    const r = await fetch(`${s.url}/v1/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
    expect([r.status, ((await r.json()) as any).error]).toEqual([400, "invalid_request"]);
    expect((await renew(c.refresh_token)).status).toBe(200);
  });

  test("a code works once: used again, the app it gave is disconnected", async () => {
    const c = await connect();
    expect(await onMcp(c.access_token)).not.toBeNull();
    // Seen in a log, without its verifier, it can't close anything
    expect((await swap(c.code, verifier())).data.error).toBe("invalid_grant");
    expect((await swap(c.code, c.v, { client_id: "https://evil.example.net/client.json" })).data.error).toBe("invalid_grant");
    expect(await onMcp(c.access_token)).not.toBeNull();
    // With it, someone swapped it before the app: what it gave closes
    expect((await swap(c.code, c.v)).data.error).toBe("invalid_grant");
    expect(await onMcp(c.access_token)).toBeNull();
    expect((await renew(c.refresh_token)).data.error).toBe("invalid_grant");
  });

  test("a code is swapped only by its client, with its address back, its PKCE verifier and its resource", async () => {
    const v = verifier();
    const code = (await answer(request(v), { approve: true, all: true, access: "read" })).url!.searchParams.get("code")!;
    expect((await swap(code, verifier())).data.error).toBe("invalid_grant");
    expect((await swap(code, v, { redirect_uri: "https://app.example.net/other" })).data.error).toBe("invalid_grant");
    expect((await swap(code, v, { client_id: "https://evil.example.net/client.json" })).data.error).toBe("invalid_grant");
    expect((await swap(code, v, { resource: "https://elsewhere.example.net/mcp" })).data.error).toBe("invalid_target");
    // None of those spent it
    const t = await swap(code, v);
    expect([t.status, t.data.scope]).toEqual([200, "read"]);
  });

  test("an app on the person's computer: any port of an address it declares there, with a warning on the page", async () => {
    const q = request(verifier(), { redirect_uri: "http://localhost:53682/cb" });
    const r = await ask(q);
    expect(r.data.redirect).toEqual({ uri: "http://localhost:53682/cb", host: "localhost:53682", loopback: true, sameHost: false });
    const c = await connect({ workspaces: ["team"], access: "read" }, { redirect_uri: "http://localhost:53682/cb" });
    expect(await onMcp(c.access_token)).not.toBeNull();
    expect((await ask(request(verifier(), { redirect_uri: "http://localhost:53682/elsewhere" }))).data.error.code).toBe("invalid_client");
    expect((await ask(request(verifier(), { redirect_uri: "http://127.0.0.1:53682/cb" }))).data.error.code).toBe("invalid_client");
  });

  test("refused: back where it asked, with access_denied, its state and who issued it", async () => {
    const a = await answer(request(verifier()), { approve: false });
    expect(a.url!.origin + a.url!.pathname).toBe(BACK);
    expect(Object.fromEntries(a.url!.searchParams)).toMatchObject({ error: "access_denied", state: "st-1", iss: issuer });
  });
});

describe("what goes wrong", () => {
  test("an address back it doesn't declare: the page says so, and nothing goes back", async () => {
    for (const redirect_uri of ["https://evil.example.org/callback", `${BACK}/more`, "https://app.example.net/callback?x=1"]) {
      const r = await ask(request(verifier(), { redirect_uri }));
      expect([redirect_uri, r.status, r.data.error.code, r.data.error.details]).toEqual([redirect_uri, 400, "invalid_client", undefined]);
      const a = await answer(request(verifier(), { redirect_uri }), { approve: true, all: true });
      expect([a.status, a.data.redirect]).toEqual([400, undefined]);
    }
  });

  test("anything else wrong goes back to the app, at its own address, with its state", async () => {
    const cases: Array<[Record<string, string | undefined>, string]> = [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ response_type: undefined }, "invalid_request"],
      [{ scope: "read admin" }, "invalid_scope"],
      [{ resource: "https://elsewhere.example.net/mcp" }, "invalid_target"],
      [{ resource: `${issuer}/v1` }, "invalid_target"],
    ];
    for (const [over, code] of cases) {
      const r = await ask(request(verifier(), over));
      expect([over, r.status, r.data.error.code]).toEqual([over, 400, code]);
      const back = new URL(r.data.error.details.redirect);
      expect([back.origin + back.pathname, back.searchParams.get("error"), back.searchParams.get("state"), back.searchParams.get("iss")]).toEqual([BACK, code, "st-1", issuer]);
    }
    // The resource may come in other capitals, or with a trailing slash: it is the same one
    expect((await ask(request(verifier(), { resource: `${issuer.toUpperCase()}/mcp/` }))).status).toBe(200);
  });

  test("never more than it asked for, nor a workspace that isn't the person's", async () => {
    const q = request(verifier(), { scope: "read" });
    const more = await answer(q, { approve: true, workspaces: ["team"], access: "write" });
    expect([more.status, more.data.error.code]).toEqual([400, "invalid_body"]);
    const notHers = await answer(request(verifier()), { approve: true, workspaces: ["solo"], access: "read" });
    expect([notHers.status, notHers.data.error.message]).toEqual([404, 'No workspace "solo" for you.']);
    const none = await answer(request(verifier()), { approve: true, access: "read" });
    expect([none.status, none.data.error.code]).toEqual([400, "invalid_body"]);
    const tooLong = await answer(request(verifier()), { approve: true, all: true, expiresInDays: 400 });
    expect([tooLong.status, tooLong.data.error.code, tooLong.data.error.hint]).toEqual([400, "invalid_body", "Choose what it reaches and for how long, and allow it again."]);
    // What she would give doesn't matter to a refusal: it always goes back
    const refused = await answer(request(verifier()), { approve: false, workspaces: [], expiresInDays: 0 });
    expect(refused.url!.searchParams.get("error")).toBe("access_denied");
  });

  test("only a person in a signed-in browser gives access: not a CLI, not a token, not an app", async () => {
    const q = request(verifier());
    expect((await answer(q, { approve: true, all: true }, { authorization: `Bearer ${ana.token}` })).status).toBe(403);
    expect((await answer(q, { approve: true, all: true }, { authorization: `Bearer ${s.token(ana.id)}` })).status).toBe(403);
    const app = await connect();
    expect((await answer(q, { approve: true, all: true }, { authorization: `Bearer ${app.access_token}` })).status).toBe(401);
    // ...and with the browser, never without the header other sites can't send
    expect((await answer(q, { approve: true, all: true }, { cookie })).status).toBe(403);
  });

  test("a client whose id or document doesn't hold can't connect, and hears nothing", async () => {
    // A document that is fine but for one thing, at its own address
    const at = (id: string, over: Record<string, unknown>) => doc({ client_id: id, ...over });
    const cases: Array<[string, unknown, string]> = [
      ["http://app.example.net/client.json", null, "isn't an https address"],
      ["https://app.example.net", null, "has no path"],
      ["https://app.example.net/", null, "has no path"],
      ["https://app.example.net/a/../client.json", null, "has . or .."],
      ["https://user@app.example.net/client.json", null, "carries a user name"],
      ["not a url", null, "isn't a URL"],
      ["https://app.example.net/missing.json", undefined, "couldn't be read from app.example.net: It answered 404"],
      ["https://app.example.net/other-id.json", doc({ client_id: CLIENT }), "names another client id"],
      ["https://app.example.net/no-name.json", at("https://app.example.net/no-name.json", { client_name: "" }), "doesn't say its name"],
      ["https://app.example.net/no-back.json", at("https://app.example.net/no-back.json", { redirect_uris: [] }), "where it may be sent back"],
      ["https://app.example.net/scheme.json", at("https://app.example.net/scheme.json", { redirect_uris: ["cursor://app/cb"] }), "neither https nor this computer"],
      ["https://app.example.net/plain-http.json", at("https://app.example.net/plain-http.json", { redirect_uris: ["http://app.example.net/cb"] }), "neither https nor this computer"],
      ["https://app.example.net/secret.json", at("https://app.example.net/secret.json", { client_secret: "s3cret" }), "holds a client secret"],
      ["https://app.example.net/basic.json", at("https://app.example.net/basic.json", { token_endpoint_auth_method: "client_secret_basic" }), "only public clients"],
      ["https://app.example.net/implicit.json", at("https://app.example.net/implicit.json", { grant_types: ["implicit"] }), "authorization code grant"],
      ["https://app.example.net/array.json", [1, 2], "isn't a JSON object"],
      ["https://app.example.net/invisible.json", at("https://app.example.net/invisible.json", { client_name: "Claude\u200b" }), "visible characters"],
      ["https://app.example.net/rtl.json", at("https://app.example.net/rtl.json", { client_name: "\u202eedualC" }), "visible characters"],
    ];
    for (const [id, document, says] of cases) {
      if (document) documents.set(id, document);
      const r = await ask(request(verifier(), { client_id: id, redirect_uri: BACK }));
      expect([id, r.status, r.data.error.code, r.data.error.details]).toEqual([id, 400, "invalid_client", undefined]);
      expect([id, r.data.error.message]).toEqual([id, expect.stringContaining(says)]);
    }
  });

  test("a document is read once and kept; a person can't make the server read endless addresses", async () => {
    const id = "https://kept.example.net/client.json";
    documents.set(id, doc({ client_id: id, redirect_uris: ["https://kept.example.net/cb"] }));
    for (let i = 0; i < 3; i++) expect((await ask(request(verifier(), { client_id: id, redirect_uri: "https://kept.example.net/cb" }))).status).toBe(200);
    expect(reads.get(id)).toBe(1);

    const carl = s.person("carl@example.org", "Carl");
    const carlCookie = (await browserSession(s.url, carl.token)).cookie;
    let last = { status: 0, data: {} as any };
    for (let i = 0; i <= LOOKUPS_PER_PERSON.max; i++) last = await ask(request(verifier(), { client_id: `https://many.example.net/${i}.json` }), carlCookie);
    expect([last.status, last.data.error.code]).toEqual([429, "too_many_requests"]);
    // What is kept still works for them, and others look up as before
    expect((await ask(request(verifier()), carlCookie)).status).toBe(200);
    expect((await ask(request(verifier(), { client_id: "https://many.example.net/x.json" }))).data.error.code).toBe("invalid_client");
  });

  test(`at most ${MAX_LIVE_APPS} connected apps that still work per person`, async () => {
    const dee = s.person("dee@example.org", "Dee");
    const deeCookie = (await browserSession(s.url, dee.token)).cookie;
    const at = new Date().toISOString();
    const far = new Date(Date.now() + DAY).toISOString();
    for (let i = 0; i < MAX_LIVE_APPS; i++) {
      s.ctx.db
        .query("INSERT INTO apps (user_id, client_id, name, redirect_uri, resource, access, all_workspaces, refresh, created_at, expires_at) VALUES (?, ?, 'x', ?, ?, 'read', 1, 1, ?, ?)")
        .run(dee.id, CLIENT, BACK, resource, at, far);
    }
    const full = await answer(request(verifier()), { approve: true, all: true }, asPerson(deeCookie));
    expect([full.status, full.data.error.code]).toEqual([409, "too_many_apps"]);
    // Full between approving and the swap: the app hears it in OAuth's words, and nothing is made
    s.ctx.db.query("UPDATE apps SET revoked_at = ? WHERE id = (SELECT MAX(id) FROM apps WHERE user_id = ?)").run(at, dee.id);
    const v = verifier();
    const code = (await answer(request(v), { approve: true, all: true }, asPerson(deeCookie))).url!.searchParams.get("code")!;
    s.ctx.db
      .query("INSERT INTO apps (user_id, client_id, name, redirect_uri, resource, access, all_workspaces, refresh, created_at, expires_at) VALUES (?, ?, 'x', ?, ?, 'read', 1, 1, ?, ?)")
      .run(dee.id, CLIENT, BACK, resource, at, far);
    const late = await swap(code, v);
    expect([late.status, late.data.error]).toEqual([400, "access_denied"]);
    expect(s.ctx.apps.liveCount(dee.id)).toBe(MAX_LIVE_APPS);
  });
});

describe("seeing and disconnecting them", () => {
  test("its person lists theirs and disconnects one: it stops at once, and the log names it", async () => {
    const c = await connect({ workspaces: ["team"], access: "read", expiresInDays: 7 });
    const app = (await onMcp(c.access_token))!.credential.id;
    const mine = (await s.call(ana.token, "GET", "/v1/me/apps")).data.apps;
    expect(mine[0]).toMatchObject({ id: app, name: "Helper", client: CLIENT, host: "app.example.net", redirectHost: "app.example.net", scope: { workspaces: ["team"], access: "read" } });
    expect(mine[0].user).toBeUndefined();
    // Not someone else's, and not with a token or the app itself
    expect((await s.call(bo.token, "DELETE", `/v1/me/apps/${app}`)).status).toBe(404);
    expect((await s.call(s.token(ana.id), "GET", "/v1/me/apps")).data.error.code).toBe("token_not_allowed");
    const gone = await s.call(ana.token, "DELETE", `/v1/me/apps/${app}`);
    expect([gone.status, gone.data]).toEqual([200, { disconnected: app }]);
    expect(await onMcp(c.access_token)).toBeNull();
    expect((await renew(c.refresh_token)).data.error).toBe("invalid_grant");
    expect((await s.call(ana.token, "DELETE", `/v1/me/apps/${app}`)).status).toBe(404);
    expect((await s.call(ana.token, "GET", "/v1/me/apps")).data.apps.some((a: any) => a.id === app)).toBe(false);
    const log = (await s.call(s.adminToken, "GET", "/v1/admin/audit?limit=20")).data.entries.filter((e: any) => e.route === "me/apps/{id}");
    expect(log.map((e: any) => [e.method, e.status, e.target])).toEqual([
      ["DELETE", 404, null],
      ["DELETE", 200, `app ${app}`],
      ["DELETE", 404, null],
    ]);
  });

  test("a server admin sees everyone's and disconnects any; the app's own revocation closes it too", async () => {
    const c = await connect();
    const app = (await onMcp(c.access_token))!.credential.id;
    const all = (await s.call(s.adminToken, "GET", "/v1/admin/apps?user=ana@example.org")).data.apps;
    expect(all.find((a: any) => a.id === app)).toMatchObject({ user: { email: "ana@example.org" }, name: "Helper" });
    expect((await s.call(ana.token, "GET", "/v1/admin/apps")).status).toBe(403);
    expect((await s.call(s.adminToken, "DELETE", `/v1/admin/apps/${app}`)).data).toEqual({ disconnected: app });
    expect(await onMcp(c.access_token)).toBeNull();

    // The app closes itself with a secret it can still use, saying who it is; a spent one, or another client, closes nothing
    const revoke = (form: Record<string, string>) =>
      fetch(`${s.url}/v1/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) }).then(async (r) => ({
        status: r.status,
        data: (await r.json()) as any,
      }));
    const d = await connect();
    const renewed = (await renew(d.refresh_token)).data;
    expect((await revoke({ token: d.refresh_token, client_id: CLIENT })).status).toBe(200);
    expect((await revoke({ token: renewed.refresh_token, client_id: "https://evil.example.net/client.json" })).status).toBe(200);
    expect((await revoke({ token: renewed.refresh_token })).data.error).toBe("invalid_request");
    expect(await onMcp(renewed.access_token)).not.toBeNull();
    expect((await revoke({ token: renewed.refresh_token, client_id: CLIENT })).status).toBe(200);
    expect(await onMcp(renewed.access_token)).toBeNull();
  });

  test("it ends: at its date, when its person is disabled, and an access token never outlives it", async () => {
    const c = await connect({ workspaces: ["team"], access: "read", expiresInDays: 1 });
    const app = (await onMcp(c.access_token))!.credential.id;
    s.ctx.db.query("UPDATE apps SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), app);
    expect(await onMcp(c.access_token)).toBeNull();
    expect((await renew(c.refresh_token)).data.error).toBe("invalid_grant");
    expect((await s.call(ana.token, "GET", "/v1/me/apps")).data.apps.some((a: any) => a.id === app)).toBe(false);

    const eve = s.person("eve@example.org", "Eve");
    await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/eve@example.org", { role: "editor" });
    const eveCookie = (await browserSession(s.url, eve.token)).cookie;
    const v = verifier();
    const code = (await answer(request(v), { approve: true, all: true, access: "write" }, asPerson(eveCookie))).url!.searchParams.get("code")!;
    const t = (await swap(code, v)).data;
    // ...and a code she approved but the app hasn't swapped yet opens nothing once she is disabled, nor after
    const v2 = verifier();
    const pending = (await answer(request(v2), { approve: true, all: true, access: "write" }, asPerson(eveCookie))).url!.searchParams.get("code")!;
    expect((await s.call(s.adminToken, "POST", "/v1/admin/users/eve@example.org/disable")).status).toBe(200);
    expect(await onMcp(t.access_token)).toBeNull();
    expect((await renew(t.refresh_token)).data.error).toBe("invalid_grant");
    expect((await swap(pending, v2)).data.error).toBe("invalid_grant");
    expect((await s.call(s.adminToken, "POST", "/v1/admin/users/eve@example.org/enable")).status).toBe(200);
    expect((await swap(pending, v2)).data.error).toBe("invalid_grant");

    // An app that ends in less than an hour gets an access token that ends with it
    const short = await connect({ workspaces: ["team"], access: "read", expiresInDays: 1 });
    const shortId = (await onMcp(short.access_token))!.credential.id;
    s.ctx.db.query("UPDATE apps SET expires_at = ? WHERE id = ?").run(new Date(Date.now() + 600_000).toISOString(), shortId);
    expect((await renew(short.refresh_token)).data.expires_in).toBeLessThanOrEqual(600);
  });

  test("an app connected for another address works nowhere: its audience is the MCP endpoint as it was", async () => {
    const c = await connect();
    const app = (await onMcp(c.access_token))!.credential.id;
    s.ctx.db.query("UPDATE apps SET resource = ? WHERE id = ?").run("https://old.example.net/mcp", app);
    expect(await onMcp(c.access_token)).toBeNull();
  });
});

/** A sample value for each parameter of a route, to call every operation without knowing it. */
const SAMPLE: Record<string, string> = { person: "ana@example.org", path: "notes/start.md", pattern: "x/**", folder: "notes", id: "1", key: "displayName", code: "BCDFGHJK", token: "x", tag: "x" };
const fill = (path: string, ws: string) => `/v1${path}`.replace(/\{\+?([A-Za-z0-9_]+)\}/g, (_, name: string) => (name === "workspace" ? ws : (SAMPLE[name] ?? "x")));

describe("what an app reaches, checked for every operation", () => {
  // The MCP endpoint runs operations through the router with the app's Principal; here the same router, given it
  let read: Principal;
  let write: Principal;
  let adminsApp: Principal;
  const as = (p: Principal) => createApi({ ...s.ctx, identity: { kind: "test", authenticate: async () => p, isOpen: () => true } }, OPERATIONS);
  const call = async (p: Principal, method: string, path: string, body?: unknown) => {
    const res = await as(p)(
      new Request(s.url + path, {
        method,
        headers: { authorization: "Bearer app", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    const text = await res.text();
    return { status: res.status, data: text && (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : text } as { status: number; data: any };
  };
  beforeAll(async () => {
    read = (await onMcp((await connect({ workspaces: ["team"], access: "read" })).access_token))!;
    write = (await onMcp((await connect({ workspaces: ["team"], access: "write" })).access_token))!;
    const adminCookie = (await browserSession(s.url, s.adminToken)).cookie;
    const v = verifier();
    const code = (await answer(request(v), { approve: true, all: true, access: "write" }, asPerson(adminCookie))).url!.searchParams.get("code")!;
    adminsApp = (await onMcp((await swap(code, v)).data.access_token))!;
    expect(adminsApp.user.isAdmin).toBe(false);
  });

  test("out of its scope, a workspace is the same 404 as for someone who isn't a member", async () => {
    const ops = OPERATIONS.filter((o) => typeof o.access === "object");
    expect(ops.length).toBeGreaterThan(20);
    for (const o of ops) {
      const r = await call(read, o.method, fill(o.path, "other"));
      expect([o.method, o.path, r.status, r.data?.error?.message]).toEqual([o.method, o.path, 404, 'No workspace "other" for you.']);
    }
  });

  test("one that only reads can't write: 403 with how to give it more, for every operation that writes", async () => {
    const writes = OPERATIONS.filter((o) => typeof o.access === "object" && o.access.workspace === "editor");
    for (const o of writes) {
      const r = await call(read, o.method, fill(o.path, "team"));
      expect([o.method, o.path, r.status, r.data.error.code]).toEqual([o.method, o.path, 403, "token_scope"]);
      expect(r.data.error.message).toBe('This connected app can only read in "team".');
      expect(r.data.error.hint).toContain("fontego account apps disconnect ID");
    }
  });

  test("no app manages a workspace, administers the server or uses an account, a server admin's neither", async () => {
    const manages = OPERATIONS.filter((o) => typeof o.access === "object" && o.access.workspace === "admin");
    for (const p of [read, write]) {
      for (const o of manages) {
        const r = await call(p, o.method, fill(o.path, "team"));
        expect([o.method, o.path, r.status, r.data.error.code]).toEqual([o.method, o.path, 403, "token_not_allowed"]);
        expect(r.data.error.message).toStartWith("A connected app can't");
      }
    }
    const closed = OPERATIONS.filter((o) => o.access === "serverAdmin" || o.access === "session");
    expect(closed.length).toBeGreaterThan(30);
    for (const o of closed) {
      const r = await call(adminsApp, o.method, fill(o.path, "team"));
      expect([o.method, o.path, r.status, r.data.error.code]).toEqual([o.method, o.path, 403, "token_not_allowed"]);
    }
  });

  test("lists show only what it reaches", async () => {
    expect((await call(read, "GET", "/v1/workspaces")).data.workspaces.map((w: any) => w.slug)).toEqual(["team"]);
    // A server admin's app reaches the workspaces its person is a member of, as a token would: not every one
    expect((await call(adminsApp, "GET", "/v1/workspaces")).data.workspaces.map((w: any) => w.slug).sort()).toEqual(["other", "solo", "team"]);
    expect((await call(read, "GET", "/v1/me")).data.credential).toMatchObject({ type: "app", label: "Helper", scope: { workspaces: ["team"], access: "read" } });
  });

  test("lists and one workspace say what the app can do, and its person's own role when that is more (2026-11-29)", async () => {
    const listed = (await call(write, "GET", "/v1/workspaces")).data;
    expect(listed.workspaces.map((w: any) => [w.slug, w.role, w.personRole])).toEqual([["team", "editor", "admin"]]);
    const one = (await call(read, "GET", "/v1/workspaces/team")).data;
    expect([one.role, one.personRole]).toEqual(["reader", "admin"]);
    // In words, as the MCP gives them to the agent and the CLI prints them
    const command = (name: string) => OPERATIONS.find((o) => o.cli && "command" in o.cli && o.cli.command?.name === name)!.cli as { command: { output: CommandOutput } };
    expect(renderOutput(command("workspaces").command.output, listed, {})).toContain("editor (your own: admin)");
    expect(renderOutput(command("workspace info").command.output, one, {})).toContain("role: reader (your own: admin)");
    // A session's answer says one role, its person's
    const own = (await s.call(ana.token, "GET", "/v1/workspaces/team")).data;
    expect([own.role, "personRole" in own]).toEqual(["admin", false]);
    expect(renderOutput(command("workspace info").command.output, own, {})).toContain("role: admin · head");
  });

  test("it writes where it may, the commit and the logs say which app, and never a protected path", async () => {
    const r = await call(write, "PUT", "/v1/workspaces/team/files/notes/from-app.md", { content: "hello\n" });
    expect(r.status).toBe(201);
    const commit = (await s.call(ana.token, "GET", "/v1/workspaces/team/history?path=notes/from-app.md")).data.commits[0];
    expect(commit.trailers).toMatchObject({ App: "Helper", "App-Id": String(write.credential.id), "User-Id": String(ana.id) });
    expect(commit.by.credential).toEqual({ type: "app", id: write.credential.id, label: "Helper" });
    const changes = (await s.call(s.adminToken, "GET", "/v1/admin/audit/changes?limit=5")).data.changes;
    expect(changes[0]).toMatchObject({ workspace: "team", credential: "app Helper (app.example.net)" });
    const guarded = await call(write, "PUT", "/v1/workspaces/team/files/AGENTS.md", { content: "# Agents\n" });
    expect([guarded.status, guarded.data.error.code]).toEqual([422, "path_protected"]);
    expect(guarded.data.error.hint).toContain("A connected app never writes a protected path");
  });

  test("a refresh token written into a workspace is refused as a secret", async () => {
    const c = await connect();
    const r = await s.call(ana.token, "PUT", "/v1/workspaces/team/files/env.sh", { content: `export T=${c.refresh_token}\n` });
    expect([r.status, r.data.error.code]).toEqual([422, "secret_content"]);
  });

  test("so is every secret of a session or an app, and a browser's cookie (2026-11-28)", async () => {
    const c = await connect();
    const cli = s.ctx.sessions.openCli(ana.id, "laptop").tokens;
    const web = s.ctx.sessions.openWeb(ana.id, "Firefox on Linux").cookie;
    for (const [what, value] of [["app access", c.access_token], ["session access", cli.accessToken], ["session refresh", cli.refreshToken], ["cookie", web]]) {
      const r = await s.call(ana.token, "PUT", `/v1/workspaces/team/files/${what.replace(" ", "-")}.txt`, { content: `token: ${value}\n` });
      expect([what, r.status, r.data.error?.code]).toEqual([what, 422, "secret_content"]);
    }
  });
});
