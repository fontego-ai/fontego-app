// Reading an app's client ID metadata document from the internet without letting it lead anywhere else: https only,
// only public addresses (and the very ones checked), no redirect, a JSON 200, 5 KB and a few seconds at most. A local
// https server with a certificate made here stands for the internet; reaching it takes the option only tests have.
// Then the rules for client ids and the addresses an app may be sent back to.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "bun";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { clientIdProblem, redirectAllowed, redirectProblem } from "../src/oauth/clients.ts";
import { fetchClientDocument, MAX_DOCUMENT_BYTES, maxAgeOf } from "../src/oauth/fetch-client.ts";
import { tempDir } from "./helpers.ts";

const dir = tempDir("fontego-cimd-");
const made = spawnSync(
  ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"],
  { stderr: "pipe", stdout: "pipe" },
);
const haveOpenssl = made.exitCode === 0;

let server: ReturnType<typeof Bun.serve>;
let base = "";
let ca = "";
let hits = 0;

beforeAll(() => {
  if (!haveOpenssl) return;
  ca = readFileSync(join(dir, "cert.pem"), "utf8");
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: ca, key: readFileSync(join(dir, "key.pem"), "utf8") },
    fetch: async (req) => {
      hits++;
      const path = new URL(req.url).pathname;
      if (path === "/client.json") return Response.json({ client_id: `${base}/client.json`, accept: req.headers.get("accept") }, { headers: { "cache-control": "public, max-age=600" } });
      if (path === "/moved") return new Response(null, { status: 302, headers: { location: "/client.json" } });
      if (path === "/text") return new Response("{}", { headers: { "content-type": "text/plain" } });
      if (path === "/big") return Response.json({ padding: "x".repeat(MAX_DOCUMENT_BYTES) });
      if (path === "/slow") return Bun.sleep(1500).then(() => Response.json({}));
      return new Response("no", { status: 404 });
    },
  });
  base = `https://localhost:${server.port}`;
});
afterAll(() => {
  server?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!haveOpenssl)("reading a document", () => {
  test("a JSON 200, asked for as JSON, with how long it may be kept", async () => {
    const got = await fetchClientDocument(`${base}/client.json`, { allowPrivate: true, ca });
    expect(JSON.parse(got.body)).toEqual({ client_id: `${base}/client.json`, accept: "application/json" });
    expect(got.maxAge).toBe(600);
  });

  test("never on this machine or a private network, whatever the name resolves to", async () => {
    await expect(fetchClientDocument(`${base}/client.json`, { ca })).rejects.toThrow(/private network/);
    await expect(fetchClientDocument(`https://127.0.0.1:${server.port}/client.json`, { ca })).rejects.toThrow(/private network \(127\.0\.0\.1\)/);
    await expect(fetchClientDocument("https://[::1]/client.json")).rejects.toThrow(/private network/);
    await expect(fetchClientDocument("https://169.254.169.254/latest/meta-data")).rejects.toThrow(/private network/);
  });

  test("only https, no redirect, only a JSON 200, at most 5 KB and a few seconds", async () => {
    const opts = { allowPrivate: true, ca };
    await expect(fetchClientDocument(`http://localhost:${server.port}/client.json`, opts)).rejects.toThrow(/only read over https/);
    await expect(fetchClientDocument(`${base}/moved`, opts)).rejects.toThrow(/redirect/);
    await expect(fetchClientDocument(`${base}/nothing`, opts)).rejects.toThrow(/answered 404/);
    await expect(fetchClientDocument(`${base}/text`, opts)).rejects.toThrow(/isn't served as JSON/);
    await expect(fetchClientDocument(`${base}/big`, opts)).rejects.toThrow(/bigger than 5 KB/);
    await expect(fetchClientDocument(`${base}/slow`, { ...opts, timeoutMs: 300 })).rejects.toThrow(/didn't answer within 0.3 seconds/);
  });

  test("it connects to the very address it checked, whatever the system's name server says (2026-11-28)", async () => {
    // localhost is checked at 127.0.0.2, where nothing listens: the request must go there, never to 127.0.0.1
    const before = hits;
    await expect(fetchClientDocument(`${base}/client.json`, { allowPrivate: true, ca, timeoutMs: 2000, lookupHost: async () => ["127.0.0.2"] })).rejects.toThrow();
    expect(hits).toBe(before);
  });

  test("the time counts from the name lookup: a slow name server holds nobody's turn longer", async () => {
    const started = Date.now();
    const slowDns = () => new Promise<string[]>((resolve) => setTimeout(() => resolve(["140.82.121.4"]), 2000));
    await expect(fetchClientDocument("https://slow.example.net/client.json", { timeoutMs: 300, lookupHost: slowDns })).rejects.toThrow(/didn't answer within 0.3 seconds/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("a certificate that isn't trusted is an error, not a document", async () => {
    await expect(fetchClientDocument(`${base}/client.json`, { allowPrivate: true })).rejects.toThrow(/couldn't be read/);
  });
});

describe("how long a document is kept, as its server says", () => {
  test("max-age, nothing when it doesn't say, and none when it says not to keep it", () => {
    expect(maxAgeOf("public, max-age=600")).toBe(600);
    expect(maxAgeOf('max-age="60"')).toBe(60);
    expect(maxAgeOf(undefined)).toBeNull();
    expect(maxAgeOf("public")).toBeNull();
    expect(maxAgeOf("no-store")).toBe(0);
    expect(maxAgeOf("private, no-cache, max-age=600")).toBe(0);
  });
});

describe("client ids and the addresses back", () => {
  const own = ["https://fontego.example.com", "https://fontego.example.com/mcp"];
  test("a client id is the https address of a document, compared as it is written", () => {
    expect(clientIdProblem("https://claude.ai/oauth/mcp-oauth-client-metadata", own)).toBeNull();
    expect(clientIdProblem("https://app.example.net:8443/client.json?v=1", own)).toBeNull();
    expect(clientIdProblem("https://app.example.net/%2e%2e/client.json", own)).toContain(". or ..");
    expect(clientIdProblem("https://app.example.net/client.json#x", own)).toContain("fragment");
    expect(clientIdProblem("https://fontego.example.com/mcp", own)).toContain("this server's own address");
  });

  test("back only to https, or to this computer over http; exactly what it declares, the port aside on this computer", () => {
    expect(redirectProblem("https://claude.ai/api/mcp/auth_callback")).toBeNull();
    expect(redirectProblem("http://127.0.0.1:9/cb")).toBeNull();
    expect(redirectProblem("http://[::1]/cb")).toBeNull();
    expect(redirectProblem("http://example.net/cb")).not.toBeNull();
    expect(redirectProblem("javascript:alert(1)")).not.toBeNull();
    expect(redirectProblem("https://a.example/cb#x")).not.toBeNull();
    const declared = ["https://claude.ai/api/mcp/auth_callback", "http://localhost/callback", "http://127.0.0.1/callback"];
    expect(redirectAllowed(declared, "https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(redirectAllowed(declared, "https://claude.ai/api/mcp/auth_callback/")).toBe(false);
    expect(redirectAllowed(declared, "https://claude.ai:443/api/mcp/auth_callback")).toBe(false);
    expect(redirectAllowed(declared, "http://localhost:53682/callback")).toBe(true);
    expect(redirectAllowed(declared, "http://127.0.0.1:1234/callback")).toBe(true);
    expect(redirectAllowed(declared, "http://localhost:53682/other")).toBe(false);
    expect(redirectAllowed(declared, "http://[::1]:53682/callback")).toBe(false);
    expect(redirectAllowed(["https://app.example.net/cb"], "https://app.example.net:8443/cb")).toBe(false);
  });
});
