// A view an extension adds, in a real browser (headless Chromium): its button after Grid and Tree, its page in a
// sandboxed frame as wide as the workspace, which loads its own scripts, modules and WebAssembly; the bridge (hello,
// tree, read, storage, open) with the viewer's permissions; a live change told to the frame; the folder of the address
// passed in; a frame that can't use the session; and, as extensions are in beta, the button marked "(beta)" and no
// view while the server has them off.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Frame, type Page } from "playwright";
import { startTestServer, tempDir, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;
let root: string;
let ana: { token: string; id: number };
let bea: { token: string; id: number };

/** The test's extension: a page that loads what an extension would, and a small client of the bridge on `window.probe` */
const PROBE_JS = `
const pending = new Map();
let next = 1;
const probe = {
  events: [],
  checks: {},
  call(op, args = {}) {
    const id = next++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      parent.postMessage({ fontego: 1, id, op, ...args }, "*");
    });
  },
  raw(message) {
    return new Promise((resolve) => {
      pending.set(message.id, resolve);
      parent.postMessage(message, "*");
    });
  },
};
window.probe = probe;
addEventListener("message", (e) => {
  if (e.source !== parent || !e.data || e.data.fontego !== 1) return;
  if (e.data.event) return probe.events.push(e.data);
  const done = pending.get(e.data.id);
  pending.delete(e.data.id);
  done?.(e.data);
});
probe.checks.origin = self.origin;
probe.checks.script = window.fromScript === true;
probe.checks.ready = (async () => {
  const out = {};
  try {
    const { instance } = await WebAssembly.instantiateStreaming(fetch("add.wasm"));
    out.wasm = instance.exports.add(2, 3);
  } catch (e) { out.wasm = String(e); }
  try { out.html = (await (await fetch("index.html")).text()).includes("Probe page"); } catch (e) { out.html = String(e); }
  // A module from a classic script needs it fetched with CORS (crossorigin), as this one is; a module script imports freely
  try { out.module = (await import("./mod.mjs")).answer; } catch (e) { out.module = String(e); }
  if (document.readyState !== "complete") await new Promise((resolve) => addEventListener("load", resolve));
  out.moduleScript = window.fromModule;
  try {
    const worker = new Worker(URL.createObjectURL(new Blob(["postMessage(6 * 7)"], { type: "text/javascript" })));
    out.worker = await new Promise((resolve) => { worker.onmessage = (e) => resolve(e.data); worker.onerror = (e) => resolve("error: " + e.message); });
  } catch (e) { out.worker = String(e); }
  try { out.cookie = document.cookie; } catch (e) { out.cookie = "blocked: " + e.name; }
  try {
    const r = await fetch("/v1/me", { credentials: "include" });
    out.me = r.status + " " + (await r.text()).slice(0, 200);
  } catch (e) { out.me = "refused: " + e.name; }
  try { await fetch("https://example.org/"); out.elsewhere = "reached"; } catch (e) { out.elsewhere = "refused"; }
  try { out.parent = parent.document.title; } catch (e) { out.parent = "blocked: " + e.name; }
  return out;
})();
`;

/** A module that adds two numbers: (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)) */
const ADD_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01, 0x03,
  0x61, 0x64, 0x64, 0x00, 0x00, 0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

function installProbe() {
  const dir = join(root, "probe");
  mkdirSync(dir, { recursive: true });
  const files: Record<string, string | Uint8Array> = {
    "fontego-extension.json": JSON.stringify({
      id: "probe",
      name: "Probe",
      version: "1.0.0",
      description: "A view for the tests.",
      views: [{ id: "files", name: "Probe", where: "files", page: "index.html" }],
    }),
    "index.html":
      '<!doctype html><meta charset="utf-8"><title>Probe page</title><script src="first.js"></script><script src="probe.js" crossorigin></script>' +
      '<script type="module" src="main.mjs"></script><p>Probe page</p>',
    "first.js": "window.fromScript = true;",
    "main.mjs": 'import { answer } from "./mod.mjs"; window.fromModule = answer + (await import("./mod.mjs")).answer;',
    "probe.js": PROBE_JS,
    "mod.mjs": "export const answer = 42;",
    "add.wasm": ADD_WASM,
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
}

async function write(token: string, ws: string, ops: unknown[], message = "A change") {
  const r = await server.call(token, "POST", `/v1/workspaces/${ws}/changes`, { baseCommit: null, client: "fontego", message, ops });
  expect(r.status).toBe(201);
  return r.data;
}

beforeAll(async () => {
  root = tempDir("fontego-extensions-");
  installProbe();
  browser = await chromium.launch();
  server = startTestServer({ env: { FONTEGO_EXTENSIONS_DIR: root } });
  // Extensions are in beta: off until a server admin turns them on (the last test sees them off)
  expect((await server.call(server.adminToken, "PUT", "/v1/admin/settings/extensions.enabled", { value: true })).status).toBe(200);
  ana = server.person("ana@example.org", "Ana Ruiz");
  bea = server.person("bea@example.org", "Bea Marín");
  for (const slug of ["code", "other"]) {
    expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug, name: slug === "code" ? "Code" : "Other" })).status).toBe(201);
  }
  await server.call(server.adminToken, "PUT", "/v1/workspaces/code/members/ana@example.org", { role: "reader" });
  await server.call(server.adminToken, "PUT", "/v1/workspaces/code/members/bea@example.org", { role: "editor" });
  await server.call(server.adminToken, "PUT", "/v1/workspaces/other/members/ana@example.org", { role: "reader" });
  const lines = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  await write(bea.token, "code", [
    { op: "put", path: "README.md", content: "# Code\n", baseHash: null },
    { op: "put", path: "src/app.ts", content: lines, baseHash: null },
    { op: "put", path: "src/lib/util.ts", content: "export const one = 1;\n", baseHash: null },
    { op: "put", path: "src/link.ts", content: "app.ts", baseHash: null, mode: "120000" },
    { op: "put", path: "bin/run", content: "#!/bin/sh\n", baseHash: null, mode: "100755" },
  ]);
  await write(server.adminToken, "other", [{ op: "put", path: "secret.md", content: "Other's own\n", baseHash: null }]);
});

afterAll(async () => {
  await browser?.close();
  server?.stop();
  rmSync(root, { recursive: true, force: true });
});

async function signedIn(token: string, at: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const code = await server.call(token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
  await page.goto(`${server.url}/${at}`);
  return { context, page };
}

/** The probe's frame, once its page has run */
async function probeFrame(page: Page): Promise<Frame> {
  const el = page.locator("iframe.extension-frame");
  await el.waitFor();
  const frame = (await el.elementHandle())!.contentFrame();
  const f = (await frame)!;
  await f.waitForFunction(() => (globalThis as any).probe !== undefined);
  return f;
}

const call = (f: Frame, op: string, args: Record<string, unknown> = {}) => f.evaluate(([op, args]) => (globalThis as any).probe.call(op, args), [op, args] as const);

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, ms = 6000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

const prefs = async (token: string) => Object.fromEntries(((await server.call(token, "GET", "/v1/me/preferences")).data.preferences as any[]).map((p) => [p.key, p.value]));

test("the switch offers the view after Grid and Tree; chosen, its frame takes the whole width and the choice is kept", async () => {
  const { context, page } = await signedIn(ana.token, "#/w/code");
  try {
    const switcher = page.locator(".view-switch");
    await switcher.locator('[data-view="probe.files"]').waitFor();
    expect(await switcher.locator("button").allTextContents()).toEqual(["Grid", "Tree", "Probe (beta)"]); // extensions are in beta
    expect(await page.locator(".ws-right").isVisible()).toBe(true);
    await switcher.getByRole("button", { name: "Probe" }).click();
    const frame = page.locator("iframe.extension-frame");
    await frame.waitFor();
    expect(await frame.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
    expect(await frame.getAttribute("src")).toBe("/x/probe/index.html");
    // As wide as the workspace: the tabs on the right hide, and so do the path and the filter
    expect(await page.locator(".ws-right").isVisible()).toBe(false);
    expect(await page.locator(".explorer-search").isVisible()).toBe(false);
    expect(await page.locator(".explorer-path").isVisible()).toBe(false);
    const [frameBox, splitBox] = [await frame.boundingBox(), await page.locator(".ws-split").boundingBox()];
    expect(Math.abs(frameBox!.width - splitBox!.width)).toBeLessThan(2);
    await waitFor(async () => (await prefs(ana.token)).filesView === "probe.files", "the choice to be kept");

    // Another page load starts in it; Grid gives the column back
    await page.reload();
    await page.locator("iframe.extension-frame").waitFor();
    expect(await switcher.getByRole("button", { name: "Probe" }).getAttribute("aria-pressed")).toBe("true");
    await switcher.getByRole("button", { name: "Grid" }).click();
    await page.locator(".tile-grid").waitFor();
    expect(await page.locator("iframe.extension-frame").count()).toBe(0);
    expect(await page.locator(".ws-right").isVisible()).toBe(true);
    await waitFor(async () => (await prefs(ana.token)).filesView === "grid", "grid to be kept");
  } finally {
    await context.close();
    await server.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
  }
}, 30_000);

test("a sandboxed page loads its own scripts, modules and WebAssembly, and can't use the session", async () => {
  await server.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: "probe.files" });
  const { context, page } = await signedIn(ana.token, "#/w/code");
  try {
    const f = await probeFrame(page);
    const checks = await f.evaluate(async () => {
      const p = (globalThis as any).probe;
      return { origin: p.checks.origin, script: p.checks.script, ...(await p.checks.ready) };
    });
    expect(checks).toMatchObject({ origin: "null", script: true, wasm: 5, html: true, module: 42, moduleScript: 84, worker: 42, elsewhere: "refused" });
    // No cookie, no reaching into the page, and /v1 never answers it as the person
    expect(checks.cookie).toStartWith("blocked");
    expect(checks.parent).toStartWith("blocked");
    expect(checks.me).not.toContain("ana@example.org");
    expect(checks.me).toMatch(/^(refused|401)/);
  } finally {
    await context.close();
    await server.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
  }
}, 30_000);

test("hello, tree, read and storage go through the bridge with the viewer's permissions", async () => {
  await server.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: "probe.files" });
  const { context, page } = await signedIn(ana.token, "#/w/code/f/src");
  try {
    const f = await probeFrame(page);
    const hello = await call(f, "hello");
    expect(hello).toMatchObject({ fontego: 1, ok: true });
    expect(hello.value).toEqual({ api: 1, extension: "probe", view: "files", workspace: { slug: "code", name: "Code" }, role: "reader", path: "src", theme: "light" });

    const tree = (await call(f, "tree")).value;
    const head = (await server.call(ana.token, "GET", "/v1/workspaces/code")).data.head;
    expect(tree.rev).toBe(head);
    // Regular files only: the link is left out
    expect(tree.files.map((x: any) => x.path)).toEqual(["README.md", "bin/run", "src/app.ts", "src/lib/util.ts"]);
    const util = tree.files.find((x: any) => x.path === "src/lib/util.ts");
    const meta = (await server.call(ana.token, "GET", "/v1/workspaces/code/files/src/lib/util.ts?meta=1")).data;
    expect(util).toEqual({ path: "src/lib/util.ts", hash: meta.hash, size: 22 });

    // Bytes as ArrayBuffers; null for what isn't a regular file here (a link, another workspace's, nothing)
    const read = await f.evaluate(async () => {
      const r = await (globalThis as any).probe.call("read", { paths: ["src/lib/util.ts", "README.md", "src/link.ts", "missing.md", "../other/secret.md", "secret.md"] });
      return { ok: r.ok, files: r.value.files.map((x: any) => ({ path: x.path, isBuffer: x.bytes instanceof ArrayBuffer, text: x.bytes ? new TextDecoder().decode(x.bytes) : null })) };
    });
    expect(read).toEqual({
      ok: true,
      files: [
        { path: "src/lib/util.ts", isBuffer: true, text: "export const one = 1;\n" },
        { path: "README.md", isBuffer: true, text: "# Code\n" },
        { path: "src/link.ts", isBuffer: false, text: null },
        { path: "missing.md", isBuffer: false, text: null },
        { path: "../other/secret.md", isBuffer: false, text: null },
        { path: "secret.md", isBuffer: false, text: null },
      ],
    });
    const tooMany = await call(f, "read", { paths: Array.from({ length: 51 }, (_, i) => `f${i}`) });
    expect(tooMany).toMatchObject({ ok: false, error: "at most 50 paths in one read" });

    // Storage: kept between visits, per extension, workspace and person
    expect((await call(f, "storage.get", { key: "analysis" })).value).toBeNull();
    expect(await call(f, "storage.set", { key: "analysis", value: { byHash: { [util.hash]: { functions: 1 } }, at: 3 } })).toMatchObject({ ok: true, value: null });
    expect((await call(f, "storage.get", { key: "analysis" })).value).toEqual({ byHash: { [util.hash]: { functions: 1 } }, at: 3 });
    expect((await call(f, "storage.set", { key: "", value: 1 })).ok).toBe(false);
    const keys = await page.evaluate(
      () =>
        new Promise<string[]>((resolve) => {
          const req = (globalThis as any).indexedDB.open("fontego-extensions");
          req.onsuccess = () => {
            const all = req.result.transaction("values").objectStore("values").getAllKeys();
            all.onsuccess = () => resolve(all.result as string[]);
          };
        }),
    );
    expect(keys).toEqual([`${ana.id}/probe/code/analysis`]);
    await page.reload();
    const again = await probeFrame(page);
    expect((await call(again, "storage.get", { key: "analysis" })).value).toEqual({ byHash: { [util.hash]: { functions: 1 } }, at: 3 });
    expect(await call(again, "storage.delete", { key: "analysis" })).toMatchObject({ ok: true });
    expect((await call(again, "storage.get", { key: "analysis" })).value).toBeNull();

    // The theme, when it changes
    await page.emulateMedia({ colorScheme: "dark" });
    await waitFor(async () => (await again.evaluate(() => (globalThis as any).probe.events.length)) > 0, "the theme event");
    expect(await again.evaluate(() => (globalThis as any).probe.events)).toEqual([{ fontego: 1, event: "theme", theme: "dark" }]);
    expect((await call(again, "hello")).value.theme).toBe("dark");

    // Nothing else, and nothing that writes
    expect(await call(again, "write", { path: "x.md", content: "x" })).toMatchObject({ ok: false, error: expect.stringContaining('there is no operation "write"') });
    expect(await again.evaluate(() => (globalThis as any).probe.raw({ fontego: 2, id: 900, op: "hello" }))).toMatchObject({ fontego: 1, id: 900, ok: false });
  } finally {
    await context.close();
    await server.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
  }
}, 30_000);

test("open shows the file as always, with the way back; the folder in the address goes to the frame", async () => {
  await server.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: "probe.files" });
  const { context, page } = await signedIn(ana.token, "#/w/code");
  try {
    const f = await probeFrame(page);
    expect((await call(f, "hello")).value.path).toBe("");
    expect(await call(f, "open", { path: "src/app.ts", line: 40 })).toMatchObject({ ok: true, value: null });
    await page.waitForURL(/#\/w\/code\/f\/src\/app\.ts$/);
    const target = page.locator("pre.code .line.is-target");
    await target.waitFor();
    expect(await target.textContent()).toBe("line 40\n");
    // The file as always, with the tabs on the right again; the frame stays, hidden, with what it had
    expect(await page.locator(".ws-right").isVisible()).toBe(true);
    expect(await page.locator("iframe.extension-frame").isVisible()).toBe(false);
    expect(await f.evaluate(() => (globalThis as any).probe.events.length)).toBe(0);
    await page.getByRole("link", { name: "Back to Probe" }).click();
    await page.waitForURL(/#\/w\/code\/f\/src$/);
    await page.locator("iframe.extension-frame").waitFor({ state: "visible" });
    await waitFor(async () => (await f.evaluate(() => (globalThis as any).probe.events.length)) > 0, "the path event");
    expect(await f.evaluate(() => (globalThis as any).probe.events)).toEqual([{ fontego: 1, event: "path", path: "src" }]);
    expect((await call(f, "hello")).value.path).toBe("src");
    // Moving to another folder by its address tells the same frame
    await page.goto(`${server.url}/#/w/code/f/src/lib`);
    await waitFor(async () => (await f.evaluate(() => (globalThis as any).probe.events.length)) > 1, "the second path event");
    expect((await f.evaluate(() => (globalThis as any).probe.events))[1]).toEqual({ fontego: 1, event: "path", path: "src/lib" });
    expect(await call(f, "open", { path: "nowhere.md" })).toMatchObject({ ok: false });
  } finally {
    await context.close();
    await server.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
  }
}, 30_000);

test("a change by someone else reaches the frame with its paths, and the tree is the new one", async () => {
  await server.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: "probe.files" });
  const { context, page } = await signedIn(ana.token, "#/w/code");
  try {
    const f = await probeFrame(page);
    await waitFor(() => server.ctx.live.streams.count(ana.id, "person") > 0, "the page to listen");
    const written = await write(bea.token, "code", [
      { op: "put", path: "src/new.ts", content: "export {};\n", baseHash: null },
      { op: "put", path: "docs/guide.md", content: "# Guide\n", baseHash: null },
    ]);
    await waitFor(async () => (await f.evaluate(() => (globalThis as any).probe.events.some((e: any) => e.event === "changes"))) === true, "the changes event");
    const changes = (await f.evaluate(() => (globalThis as any).probe.events)).filter((e: any) => e.event === "changes");
    expect(changes).toEqual([{ fontego: 1, event: "changes", rev: written.commit, paths: ["docs/guide.md", "src/new.ts"] }]);
    const tree = (await call(f, "tree")).value;
    expect(tree.rev).toBe(written.commit);
    expect(tree.files.map((x: any) => x.path)).toContain("src/new.ts");
    const read = await f.evaluate(async () => {
      const r = await (globalThis as any).probe.call("read", { paths: ["src/new.ts"] });
      return new TextDecoder().decode(r.value.files[0].bytes);
    });
    expect(read).toBe("export {};\n");
  } finally {
    await context.close();
    await server.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
  }
}, 30_000);

test("a view that isn't installed shows the grid, and the choice stays", async () => {
  await server.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: "gone.files" });
  const { context, page } = await signedIn(ana.token, "#/w/code");
  try {
    await page.locator(".tile-grid").waitFor();
    expect(await page.locator(".view-switch").getByRole("button", { name: "Grid" }).getAttribute("aria-pressed")).toBe("true");
    expect(await page.locator("iframe.extension-frame").count()).toBe(0);
    expect((await prefs(ana.token)).filesView).toBe("gone.files");
  } finally {
    await context.close();
    await server.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
  }
}, 30_000);

test("a frame that goes to another document stops talking to the bridge, and the view says so", async () => {
  await server.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: "probe.files" });
  const { context, page } = await signedIn(ana.token, "#/w/code");
  try {
    const f = await probeFrame(page);
    await f.evaluate(() => { (globalThis as any).location.href = "index.html?another"; });
    await page.locator(".extension-stopped").waitFor();
    expect(await page.locator("iframe.extension-frame").count()).toBe(0);
  } finally {
    await context.close();
    await server.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
  }
}, 30_000);

test("in beta: off on the server, no view is offered, and one chosen shows the grid until they are on again", async () => {
  await server.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: "probe.files" });
  expect((await server.call(server.adminToken, "PUT", "/v1/admin/settings/extensions.enabled", { value: false })).status).toBe(200);
  const { context, page } = await signedIn(ana.token, "#/w/code");
  try {
    const switcher = page.locator(".view-switch");
    await switcher.getByRole("button", { name: "Grid" }).waitFor();
    expect(await switcher.locator("button").allTextContents()).toEqual(["Grid", "Tree"]);
    expect(await switcher.getByRole("button", { name: "Grid" }).getAttribute("aria-pressed")).toBe("true");
    expect(await page.locator("iframe.extension-frame").count()).toBe(0);
    expect((await server.call(ana.token, "GET", "/v1/me/preferences/filesView")).data.value).toBe("probe.files");
  } finally {
    await context.close();
    await server.call(server.adminToken, "PUT", "/v1/admin/settings/extensions.enabled", { value: true });
    await server.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
  }
}, 30_000);
