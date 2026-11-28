// An app connecting to the MCP through OAuth from end to end, with the official SDK's client playing the app (as
// claude.ai or Claude Code would): it finds this server's authorization server from the MCP's 401, is known by its
// client ID metadata document, sends the person to the consent page (played here by the test, as the browser), swaps
// the code with PKCE and the resource, checks who issued it (iss), and then works through the MCP within what the
// person gave it, renewing by itself when its access ends, until it is disconnected.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { authorizationOf } from "../src/oauth/metadata.ts";
import { browserSession, startTestServer, type TestServer } from "./helpers.ts";

const CLIENT = "https://app.example.net/oauth/client.json";
const BACK = "http://127.0.0.1:53999/callback";

/** What an app keeps between runs, and the browser it would open: the SDK drives it */
class TestApp implements OAuthClientProvider {
  readonly clientMetadataUrl = CLIENT;
  readonly redirectUrl = BACK;
  readonly clientMetadata: OAuthClientMetadata = {
    client_name: "Test app",
    redirect_uris: [BACK],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  info?: StoredOAuthClientInformation;
  stored?: StoredOAuthTokens;
  verifier?: string;
  discovery?: OAuthDiscoveryState;
  lastState?: string;
  /** Where the SDK sent the browser, last */
  opened?: URL;
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: StoredOAuthClientInformation) {
    this.info = info;
  }
  tokens() {
    return this.stored;
  }
  saveTokens(tokens: StoredOAuthTokens) {
    this.stored = tokens;
  }
  state() {
    this.lastState = crypto.randomUUID();
    return this.lastState;
  }
  saveDiscoveryState(state: OAuthDiscoveryState) {
    this.discovery = state;
  }
  discoveryState() {
    return this.discovery;
  }
  redirectToAuthorization(url: URL) {
    this.opened = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier!;
  }
}

let s: TestServer;
let ana: { token: string; id: number };
let cookie = "";
const reads = new Map<string, number>();

beforeAll(async () => {
  s = startTestServer({
    clientDocuments: async (url) => {
      reads.set(url, (reads.get(url) ?? 0) + 1);
      return { body: JSON.stringify({ client_id: CLIENT, client_name: "Test app", redirect_uris: [BACK], grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none" }), maxAge: null };
    },
  });
  // The app reaches this server at its own address, as clients reach a real one at its public URL
  s.ctx.config.publicUrl = s.url;
  s.ctx.authorization = authorizationOf(s.ctx.config);
  ana = s.person("ana@example.org", "Ana");
  for (const slug of ["team", "other"]) expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug })).status).toBe(201);
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/ana@example.org", { role: "editor" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/other/members/ana@example.org", { role: "editor" });
  for (const ws of ["team", "other"]) await s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/files/notes.md`, { content: `# ${ws}\n` });
  cookie = (await browserSession(s.url, ana.token)).cookie;
});
afterAll(() => s.stop());

const mcpUrl = () => new URL(`${s.url}/mcp`);
const transport = (app: TestApp) => new StreamableHTTPClientTransport(mcpUrl(), { authProvider: app });

/** The person in the browser: reads the page's request, and answers it with what she gives the app. */
async function decide(url: URL, decision: Record<string, unknown>) {
  const page = await fetch(`${s.url}/v1/oauth/authorize?${url.searchParams}`, { headers: { cookie } });
  expect(page.status).toBe(200);
  const answer = await fetch(`${s.url}/v1/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, "x-requested-with": "fontego-web" },
    body: JSON.stringify({ ...Object.fromEntries(url.searchParams), approve: true, ...decision }),
  });
  expect(answer.status).toBe(200);
  return { request: (await page.json()) as any, back: new URL(((await answer.json()) as any).redirect) };
}

/** The first connection: the 401, the consent, the code swapped. Returns the app, connected. */
async function connectApp(decision: Record<string, unknown>): Promise<{ app: TestApp; client: Client; request: any }> {
  const app = new TestApp();
  const first = new Client({ name: "Test app", version: "1.0.0" });
  const pending = transport(app);
  await expect(first.connect(pending)).rejects.toBeInstanceOf(UnauthorizedError);
  const { request, back } = await decide(app.opened!, decision);
  expect(back.searchParams.get("state")).toBe(app.lastState!);
  await pending.finishAuth(back.searchParams);
  const client = new Client({ name: "Test app", version: "1.0.0" });
  await client.connect(transport(app));
  return { app, client, request };
}

describe("an app connects to the MCP through OAuth, with the SDK's client", () => {
  test("from the MCP's 401 to its tools: discovery, its document, the consent, PKCE, the resource and iss", async () => {
    const { app, client, request } = await connectApp({ workspaces: ["team"], access: "write" });
    // Where the SDK sent the browser: this server's page, as the client its document says, for the MCP
    const opened = app.opened!;
    expect(opened.origin + opened.pathname).toBe(`${s.url}/oauth/authorize`);
    expect(Object.fromEntries(opened.searchParams)).toMatchObject({
      response_type: "code",
      client_id: CLIENT,
      redirect_uri: BACK,
      code_challenge_method: "S256",
      resource: `${s.url}/mcp`,
      scope: "read write",
    });
    expect(request).toMatchObject({ client: { id: CLIENT, name: "Test app", host: "app.example.net" }, redirect: { loopback: true }, asks: "write" });
    expect(app.stored).toMatchObject({ token_type: "Bearer", scope: "read write" });
    expect(app.stored!.access_token).toStartWith("fontego_mcp_at_");
    expect(reads.get(CLIENT)).toBeGreaterThanOrEqual(1);

    // Its tools: what an app may use, never its person's account nor the server
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("cat");
    expect(names).toContain("write");
    expect(names.some((n) => n.startsWith("account_") || n.startsWith("admin_"))).toBe(false);

    // It writes where it was let, and the history says which app, as an agent
    const w = (await client.callTool({ name: "write", arguments: { workspace: "team", path: "from-app.md", content: "hello\n" } })) as any;
    expect(w.isError).toBeFalsy();
    const commit = (await s.call(ana.token, "GET", "/v1/workspaces/team/history?path=from-app.md")).data.commits[0];
    expect(commit.trailers).toMatchObject({ App: "Test app", Client: "mcp", "User-Id": String(ana.id) });
    expect(commit.trailers.Agent).toBeTruthy();
    // ...and a workspace it wasn't given is nowhere
    const other = (await client.callTool({ name: "cat", arguments: { workspace: "other", path: "notes.md" } })) as any;
    expect(other.isError).toBe(true);
    // Its access works only here
    expect((await s.call(app.stored!.access_token, "GET", "/v1/workspaces")).data.error.code).toBe("mcp_only");
    await client.close();
  });

  test("it renews by itself when its access ends, and stops once its person disconnects it", async () => {
    const { app, client } = await connectApp({ all: true, access: "read" });
    expect(app.stored!.scope).toBe("read");
    const firstRefresh = app.stored!.refresh_token;
    // An hour later: its access token ended; the SDK renews it with the refresh token, which rotates
    s.ctx.db.query("UPDATE app_secrets SET expires_at = ? WHERE kind = 'access'").run(new Date(Date.now() - 1000).toISOString());
    // (the SDK may ask twice at once with the same refresh token: both are answered, as one client's)
    const read = (await client.callTool({ name: "cat", arguments: { workspace: "other", path: "notes.md" } })) as any;
    expect(read.isError).toBeFalsy();
    expect(app.stored!.refresh_token).not.toBe(firstRefresh);
    // Reading only: writing is refused, with how to give it more
    const write = (await client.callTool({ name: "write", arguments: { workspace: "team", path: "x.md", content: "x\n" } }).catch((e: Error) => e)) as any;
    expect(write instanceof Error || write.isError).toBe(true);

    const id = (await s.call(ana.token, "GET", "/v1/me/apps")).data.apps[0].id;
    expect((await s.call(ana.token, "DELETE", `/v1/me/apps/${id}`)).status).toBe(200);
    // Disconnected: its token is refused and its refresh too, so nothing it asks gets through any more
    await expect(client.listTools()).rejects.toBeTruthy();
    const refused = s.ctx.db.query("SELECT status FROM access_log WHERE route = 'oauth/token' ORDER BY id DESC LIMIT 1").get() as { status: number };
    expect(refused.status).toBe(400);
    await client.close();
  });

  test("in the protocol's newer era too", async () => {
    const app = new TestApp();
    const modern = { versionNegotiation: { mode: { pin: "2026-07-28" } } } as never;
    const first = new Client({ name: "Test app", version: "1.0.0" }, modern);
    const pending = transport(app);
    await expect(first.connect(pending)).rejects.toBeInstanceOf(UnauthorizedError);
    const { back } = await decide(app.opened!, { workspaces: ["team"], access: "read" });
    await pending.finishAuth(back.searchParams);
    const client = new Client({ name: "Test app", version: "1.0.0" }, modern);
    await client.connect(transport(app));
    const read = (await client.callTool({ name: "cat", arguments: { workspace: "team", path: "notes.md" } })) as any;
    expect(read.isError).toBeFalsy();
    await client.close();
  });
});

