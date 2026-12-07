// The extensions installed with the server (extensionsDir): each one's fontego-extension.json read and checked, one
// with a problem listed with it and nothing of it offered or served, GET /v1/extensions for anyone signed in, and its
// files served at /x/<id>/... with their policy: only inside the extension's folder, never a hidden file or a link out.
// They are in beta, so these tests turn them on first; off, nothing of them is offered or served (beta.test.ts).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXTENSION_CSP } from "../src/extensions/files.ts";
import { runDoctor } from "../src/install/doctor.ts";
import { startTestServer, tempDir, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string; id: number };
let root: string;
let outside: string;

/** An extension's folder: its files, and its manifest as given (an object is written as JSON) */
function extension(name: string, files: Record<string, string | Uint8Array>, manifest?: unknown) {
  const dir = join(root, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  if (manifest !== undefined) writeFileSync(join(dir, "fontego-extension.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  return dir;
}

const manifestOf = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  name: "Map",
  version: "0.1.0",
  description: "The folder as a map.",
  views: [{ id: "files", name: "Map", where: "files", page: "index.html" }],
  ...more,
});

const listed = async (token = ana.token) => (await s.call(token, "GET", "/v1/extensions")).data.extensions as Array<Record<string, any>>;
const problemOf = async (id: string) => (await listed()).find((e) => e.id === id)?.problem as string | undefined;

beforeAll(async () => {
  root = tempDir("fontego-extensions-");
  outside = tempDir("fontego-outside-");
  writeFileSync(join(outside, "secret.js"), "secret");
  s = startTestServer({ env: { FONTEGO_EXTENSIONS_DIR: root } });
  ana = s.person("ana@example.org", "Ana");
  // Extensions are in beta: off until a server admin turns them on (beta.test.ts)
  expect((await s.call(s.adminToken, "PUT", "/v1/admin/settings/extensions.enabled", { value: true })).status).toBe(200);
  extension(
    "map",
    {
      "index.html": "<!doctype html><script src=\"app.js\"></script>",
      "app.js": "console.log('map')",
      "lib/engine.mjs": "export {}",
      "lib/engine.wasm": new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
      "style.css": "body{}",
      "data.json": "{}",
      "icon.svg": "<svg/>",
      "fonts/a.woff2": "x",
      "notes.txt": "hello",
      "img/a.png": "png",
      "img/b.jpg": "jpg",
      "img/c.webp": "webp",
      ".env": "SECRET=1",
      ".hidden/x.js": "hidden",
      "tool.sh": "#!/bin/sh",
      "page two.html": "<p>two</p>",
    },
    manifestOf("map", { views: [{ id: "files", name: "Map", where: "files", page: "index.html" }, { id: "second", name: "Second", where: "files", page: "page two.html" }] }),
  );
  symlinkSync(join(outside, "secret.js"), join(root, "map", "out.js"));
  symlinkSync(join(root, "map", "app.js"), join(root, "map", "in.js"));
});
afterAll(() => {
  s.stop();
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("the manifest", () => {
  test("lists each extension with its views and the address of each page, for anyone signed in", async () => {
    const all = await listed();
    expect(all.find((e) => e.id === "map")).toEqual({
      id: "map",
      name: "Map",
      version: "0.1.0",
      description: "The folder as a map.",
      views: [
        { id: "files", name: "Map", where: "files", url: "/x/map/index.html" },
        { id: "second", name: "Second", where: "files", url: "/x/map/page%20two.html" },
      ],
    });
    // A token too: it names what the server has, nothing of any workspace
    expect((await s.call(s.token(ana.id, { access: "read" }), "GET", "/v1/extensions")).status).toBe(200);
    expect((await fetch(`${s.url}/v1/extensions`)).status).toBe(401);
  });

  test("an extension with a problem is listed with it, without views", async () => {
    const cases: Array<[string, unknown, string]> = [
      ["no-manifest", undefined, "it has no fontego-extension.json"],
      ["not-json", "{ id: ", "fontego-extension.json isn't valid JSON"],
      ["other-id", manifestOf("someone-else"), 'id is "someone-else", and it must be its folder\'s name, "other-id"'],
      ["extra-key", manifestOf("extra-key", { permissions: ["all"] }), "has keys an extension doesn't take (permissions)"],
      ["bad-where", manifestOf("bad-where", { views: [{ id: "a", name: "A", where: "sidebar", page: "index.html" }] }), "views.0.where is where the view shows: files"],
      ["no-views", manifestOf("no-views", { views: [] }), "views is empty"],
      ["no-page", manifestOf("no-page", { views: [{ id: "a", name: "A", where: "files", page: "missing.html" }] }), 'views.0.page "missing.html" isn\'t a file of the extension'],
      ["up-page", manifestOf("up-page", { views: [{ id: "a", name: "A", where: "files", page: "../map/index.html" }] }), "isn't a path inside the extension's folder"],
      ["js-page", manifestOf("js-page", { views: [{ id: "a", name: "A", where: "files", page: "app.js" }] }), "isn't an HTML page"],
      ["twice", manifestOf("twice", { views: [{ id: "a", name: "A", where: "files", page: "index.html" }, { id: "a", name: "B", where: "files", page: "index.html" }] }), 'views.1.id "a" is there twice'],
      ["Upper", manifestOf("Upper"), "its folder's name can't be an extension's id"],
    ];
    for (const [name, manifest] of cases) extension(name, { "index.html": "<p>x</p>", "app.js": "x" }, manifest);
    try {
      const all = await listed();
      for (const [name, , problem] of cases) {
        const e = all.find((x) => x.id === name);
        expect(e?.problem, name).toContain(problem);
        expect(e?.views, name).toEqual([]);
      }
      // What could be read of a broken manifest still names it
      expect(all.find((e) => e.id === "extra-key")).toMatchObject({ name: "Map", version: "0.1.0" });
      // Nothing of them is served
      expect((await fetch(`${s.url}/x/extra-key/index.html`)).status).toBe(404);
      expect((await fetch(`${s.url}/x/no-manifest/index.html`)).status).toBe(404);
      // doctor names each one
      const check = (await runDoctor({ ...s.ctx.config, publicUrl: s.url })).checks.find((c) => c.check === "extensions")!;
      expect(check.status).toBe("warn");
      expect(check.detail).toContain("bad-where: fontego-extension.json: views.0.where");
    } finally {
      for (const [name] of cases) rmSync(join(root, name), { recursive: true, force: true });
    }
    // Hidden folders and loose files are no extensions
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, "README.md"), "# Our extensions\n");
    expect((await listed()).map((e) => e.id)).toEqual(["map"]);
    expect(await problemOf("map")).toBeUndefined();
    expect((await runDoctor({ ...s.ctx.config, publicUrl: s.url })).checks.find((c) => c.check === "extensions")).toMatchObject({ status: "ok", detail: "1 extension(s): map 0.1.0" });
  });

  test("without extensionsDir there are none, and doctor says nothing of them", async () => {
    const plain = startTestServer({ env: { FONTEGO_EXTENSIONS_ENABLED: "true" } });
    try {
      expect((await plain.call(plain.adminToken, "GET", "/v1/extensions")).data).toEqual({ enabled: true, extensions: [] });
      expect((await fetch(`${plain.url}/x/map/index.html`)).status).toBe(404);
      expect((await runDoctor({ ...plain.ctx.config, publicUrl: plain.url })).checks.some((c) => c.check === "extensions")).toBe(false);
    } finally {
      plain.stop();
    }
  });
});

describe("the files", () => {
  test("served with their type and a sandboxed policy, cross-origin readable, never framed elsewhere", async () => {
    const types: Record<string, string> = {
      "index.html": "text/html; charset=utf-8",
      "app.js": "text/javascript; charset=utf-8",
      "lib/engine.mjs": "text/javascript; charset=utf-8",
      "lib/engine.wasm": "application/wasm",
      "style.css": "text/css; charset=utf-8",
      "data.json": "application/json; charset=utf-8",
      "icon.svg": "image/svg+xml",
      "fonts/a.woff2": "font/woff2",
      "notes.txt": "text/plain; charset=utf-8",
      "img/a.png": "image/png",
      "img/b.jpg": "image/jpeg",
      "img/c.webp": "image/webp",
      "page%20two.html": "text/html; charset=utf-8",
      "in.js": "text/javascript; charset=utf-8",
    };
    for (const [path, type] of Object.entries(types)) {
      const res = await fetch(`${s.url}/x/map/${path}`);
      expect([path, res.status, res.headers.get("content-type")]).toEqual([path, 200, type]);
    }
    const res = await fetch(`${s.url}/x/map/index.html`);
    expect(await res.text()).toBe('<!doctype html><script src="app.js"></script>');
    const h = Object.fromEntries(res.headers);
    expect(h["content-security-policy"]).toBe(EXTENSION_CSP);
    expect(h["content-security-policy"]).toStartWith("sandbox allow-scripts allow-downloads;");
    expect(h["content-security-policy"]).toContain("frame-ancestors 'self'");
    expect(h).toMatchObject({
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-cache",
      "x-robots-tag": "noindex, nofollow",
    });
    expect(h["x-frame-options"]).toBeUndefined();
    expect(h["set-cookie"]).toBeUndefined();
    expect(new Uint8Array(await (await fetch(`${s.url}/x/map/lib/engine.wasm`)).arrayBuffer())).toEqual(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  });

  test("HEAD, and the same file again is a 304", async () => {
    const head = await fetch(`${s.url}/x/map/app.js`, { method: "HEAD" });
    expect([head.status, head.headers.get("content-length"), await head.text()]).toEqual([200, "18", ""]);
    const etag = head.headers.get("etag")!;
    expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
    const again = await fetch(`${s.url}/x/map/app.js`, { headers: { "if-none-match": etag } });
    expect([again.status, await again.text()]).toEqual([304, ""]);
    expect((await fetch(`${s.url}/x/map/app.js`, { headers: { "if-none-match": '"other"' } })).status).toBe(200);
    for (const method of ["POST", "PUT", "DELETE"]) {
      const r = await fetch(`${s.url}/x/map/app.js`, { method });
      expect([method, r.status, r.headers.get("allow")]).toEqual([method, 405, "GET, HEAD"]);
    }
  });

  test("nothing outside the extension's folder, hidden, of another kind or of an unknown extension", async () => {
    const paths = [
      "/x/map/.env",
      "/x/map/.hidden/x.js",
      "/x/map/%2Eenv",
      "/x/map/lib%2Fengine.mjs",
      "/x/map/%2e%2e/%2e%2e/%2e%2e/etc/passwd",
      "/x/map/..%2Fmap%2Fapp.js",
      "/x/map/lib/..%2F..%2F..%2Fetc%2Fpasswd",
      "/x/map/lib%5Cengine.mjs",
      "/x/map/out.js",
      "/x/map/tool.sh",
      "/x/map/fontego-extension",
      "/x/map/lib",
      "/x/map/lib/",
      "/x/map/",
      "/x/map",
      "/x/",
      "/x/nope/index.html",
      "/x/MAP/index.html",
      "/x/map/%zz",
      "/x/map/missing.js",
    ];
    for (const p of paths) {
      const res = await fetch(`${s.url}${p}`);
      expect([p, res.status]).toEqual([p, 404]);
      expect(await res.text()).not.toContain("secret");
    }
    // A link inside the folder is the file it leads to; one out of it, nothing (above). The folder itself may be a link.
    const linked = join(tempDir("fontego-linked-"), "elsewhere");
    mkdirSync(linked);
    writeFileSync(join(linked, "index.html"), "<p>linked</p>");
    writeFileSync(join(linked, "fontego-extension.json"), JSON.stringify(manifestOf("linked")));
    symlinkSync(linked, join(root, "linked"));
    try {
      expect(await (await fetch(`${s.url}/x/linked/index.html`)).text()).toBe("<p>linked</p>");
      expect((await listed()).find((e) => e.id === "linked")?.views).toEqual([{ id: "files", name: "Map", where: "files", url: "/x/linked/index.html" }]);
    } finally {
      rmSync(join(root, "linked"));
      rmSync(join(linked, ".."), { recursive: true, force: true });
    }
  });

  test("the web app may frame them: its policy has frame-src 'self'", async () => {
    const csp = (await fetch(`${s.url}/`)).headers.get("content-security-policy")!;
    expect(csp).toContain("frame-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
  });
});
