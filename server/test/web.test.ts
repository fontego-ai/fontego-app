import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { VERSION } from "../src/config.ts";
import { browserSession, startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string; id: number };

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "team", description: "Our shared notes", category: "clients" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/ana@example.org", { role: "editor" });
});
afterAll(() => s.stop());

const JSON_TYPE = { "content-type": "application/json" };
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0]!;

describe("web app", () => {
  test("the visible name goes into the page as text, whatever it holds (2026-11-28)", async () => {
    // A string replacement read $` and $' in it as the page before and after: the page came out twice
    const set = await s.call(s.adminToken, "PUT", "/v1/admin/settings/displayName", { value: "Acme $` $' $& <b>" });
    expect(set.status).toBe(200);
    try {
      const html = await (await fetch(`${s.url}/`)).text();
      expect(html.match(/<script /g)?.length).toBe(1);
      expect(html).toContain('data-name="Acme $` $&#39; $&#38; &#60;b&#62;"');
    } finally {
      await s.call(s.adminToken, "DELETE", "/v1/admin/settings/displayName");
    }
  });

  test("serves the page, script, styles and icon with a strict policy", async () => {
    const page = await fetch(`${s.url}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    const html = await page.text();
    expect(html).toContain('<script type="module" src="/app.js">');
    expect(html).toContain('data-name="Fontego"');
    const js = await fetch(`${s.url}/app.js`);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect((await js.text()).length).toBeGreaterThan(1000);
    expect((await fetch(`${s.url}/app.css`)).status).toBe(200);
    // The page asks for the icon by its fingerprint, which changes with it, so no browser keeps an old one
    const iconHref = html.match(/<link rel="icon" href="([^"]+)"/)?.[1] ?? "";
    expect(iconHref).toMatch(/^\/favicon\.svg\?v=[0-9a-f]{12}$/);
    const icon = await fetch(`${s.url}${iconHref}`);
    const svg = await icon.text();
    expect(svg).toContain(VERSION);
    expect(iconHref.endsWith(new Bun.CryptoHasher("sha256").update(svg).digest("hex").slice(0, 12))).toBe(true);
    expect(icon.headers.get("cache-control")).toContain("immutable");
    const plain = await fetch(`${s.url}/favicon.svg`);
    expect(await plain.text()).toBe(svg);
    expect(plain.headers.get("cache-control")).toBe("no-cache");
    expect((await fetch(`${s.url}/favicon.svg?v=000000000000`)).headers.get("cache-control")).toBe("no-cache");
    expect((await fetch(`${s.url}/nope`)).status).toBe(404);
  });
});

describe("browser sessions", () => {
  test("a token never opens the web app; a one-time code opens a session in an HttpOnly cookie, never a secret it knew", async () => {
    // A token reaches only its scope: a browser session would reach everything its person does.
    const token = s.token(ana.id, { workspaces: ["team"], access: "read" });
    const withToken = await fetch(`${s.url}/v1/session`, { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ token }) });
    expect(withToken.status).toBe(400);
    expect((await s.call(token, "POST", "/v1/session/code")).data.error).toMatchObject({ code: "token_not_allowed", hint: expect.stringContaining("fontego login") });
    const { res } = await browserSession(s.url, ana.token);
    expect(res.status).toBe(200);
    const header = res.headers.get("set-cookie")!;
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Strict");
    const cookie = cookieOf(res);
    expect(cookie).not.toContain(ana.token);
    const me = await fetch(`${s.url}/v1/me`, { headers: { cookie } });
    expect(((await me.json()) as any).credential).toMatchObject({ type: "session", kind: "web" });
  });

  test("changes made with the cookie need the app's header", async () => {
    const { cookie } = await browserSession(s.url, ana.token);
    const body = JSON.stringify({ baseCommit: null, ops: [{ op: "put", path: "a.md", content: "a", baseHash: null }] });
    const forged = await fetch(`${s.url}/v1/workspaces/team/changes`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body });
    expect(forged.status).toBe(403);
    const ok = await fetch(`${s.url}/v1/workspaces/team/changes`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-requested-with": "fontego-web" },
      body,
    });
    expect(ok.status).toBe(201);
    const info = await s.call(ana.token, "GET", "/v1/workspaces/team");
    expect(info.data.updatedBy).toBe("Ana");
    expect(info.data.updatedAt).toBeTruthy();
    expect(info.data.description).toBe("Our shared notes");
  });

  test("fontego open: a one-time code becomes a session once", async () => {
    const code = await s.call(ana.token, "POST", "/v1/session/code");
    expect(code.status).toBe(201);
    expect(code.data.url).toContain("#/login?code=");
    const first = await fetch(`${s.url}/v1/session`, { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ code: code.data.code }) });
    expect(first.status).toBe(200);
    const again = await fetch(`${s.url}/v1/session`, { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ code: code.data.code }) });
    expect(again.status).toBe(401);
  });

  test("signing out revokes the session", async () => {
    const { cookie } = await browserSession(s.url, ana.token);
    const out = await fetch(`${s.url}/v1/session`, { method: "DELETE", headers: { cookie } });
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await fetch(`${s.url}/v1/me`, { headers: { cookie } })).status).toBe(401);
    expect((await s.call(ana.token, "GET", "/v1/me")).status).toBe(200); // the person's CLI session still works
  });
});
