// What the quality plan asked of the web (docs: WEB-4, WEB-5, SRV-3), in a real browser (headless Chromium): a tab
// shows one revision, its tree and its files read at the same commit even when one comes in between, and the new one
// comes after; an admin's change that ends after the person went elsewhere updates the list and the sidebar and keeps
// the page they chose; an image comes down once; moving from one file to another doesn't ask for the list of
// workspaces, however many there are; and the home's filter reads whole on a phone.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page, type Request } from "playwright";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number };

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** A write as someone's CLI would send it, over what the file is now */
async function write(ws: string, path: string, content: string, token = server.adminToken) {
  const meta = await server.call(token, "GET", `/v1/workspaces/${ws}/files/${path}?meta=1`);
  const r = await server.call(token, "POST", `/v1/workspaces/${ws}/changes`, {
    baseCommit: null,
    client: "fontego",
    message: `Write ${path}`,
    ops: [{ op: "put", path, content, baseHash: meta.status === 200 ? meta.data.hash : null }],
  });
  expect(r.status).toBe(201);
  return r.data.commit as string;
}

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  ana = server.person("ana@example.org", "Ana");
  for (const [slug, name] of [["team", "Team"], ["other", "Other"], ["rev", "Revisions"], ["pics", "Pictures"]]) {
    expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug, name })).status).toBe(201);
    await server.call(server.adminToken, "PUT", `/v1/workspaces/${slug}/members/ana@example.org`, { role: "editor" });
  }
  await write("rev", "a.md", "# First A\n");
  await write("rev", "b.md", "# First B\n");
  for (const ws of ["team", "other"]) await write(ws, "README.md", `# Inside ${ws}\n`);
  for (const ws of ["team", "other"]) await write(ws, "notes.md", `# Notes of ${ws}\n`);
  expect((await server.call(server.adminToken, "PUT", "/v1/workspaces/pics/files/pic.png", { contentBase64: PNG })).status).toBe(201);
  await write("pics", "page.md", "# A page\n\n![The picture](pic.png)\n");
  await server.call(server.adminToken, "PUT", "/v1/me/preferences/pinned/team");
}, 20_000);

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

async function signIn(page: Page, token = server.adminToken) {
  page.setDefaultTimeout(6000);
  const code = await server.call(token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
}

/** Holds the requests that match until released: the server hasn't seen them yet */
async function hold(page: Page, match: (r: Request) => boolean) {
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const asked = new Promise<void>((r) => (started = r));
  await page.route(
    () => true,
    async (route) => {
      if (!match(route.request())) return route.fallback();
      started();
      await held;
      await route.continue();
    },
  );
  return { asked, release };
}

const path = (r: Request) => new URL(r.url()).pathname;

test("WEB-4: the tree and the file of a tab are one revision even with a commit in between; the new one comes after", async () => {
  const page = await browser.newPage();
  const reads: URL[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/v1/workspaces/rev/")) reads.push(u);
  });
  try {
    await signIn(page, ana.token);
    const first = (await server.call(ana.token, "GET", "/v1/workspaces/rev")).data.head;
    const gate = await hold(page, (r) => path(r) === "/v1/workspaces/rev/tree" && new URL(r.url()).searchParams.has("recursive"));
    await page.goto(`${server.url}/#/w/rev/f/a.md`);
    await gate.asked;
    const second = await write("rev", "a.md", "# Second A\n");
    gate.release();
    await page.getByRole("heading", { name: "Second A" }).waitFor();
    // Each drawing read the file at the revision of its tree: first the one the page knew, then the new one
    const at = (p: string, filter: (u: URL) => boolean = () => true) =>
      reads.filter((u) => u.pathname === `/v1/workspaces/rev/${p}` && filter(u)).map((u) => u.searchParams.get("rev"));
    expect(at("tree", (u) => u.searchParams.has("recursive"))).toEqual([first, second]);
    expect(at("files/a.md")).toEqual([first, second]);
    // Never a file of one revision under the folders of another
    expect(at("tree", (u) => u.searchParams.has("last")).every((r) => r === first || r === second)).toBe(true);
    expect(new URL(page.url()).hash).toBe("#/w/rev/f/a.md");
  } finally {
    await page.close();
  }
}, 30_000);

/**
 * An admin's write held until they are on another page that has read the list as it was; then let go. With no live
 * events, so it is the write's own end that brings the list up to date.
 */
async function heldWrite(page: Page, match: (r: Request) => boolean, start: () => Promise<void>) {
  await page.route("**/v1/events", (route) => route.abort());
  const gate = await hold(page, match);
  await start();
  await gate.asked;
  const listed = page.waitForResponse((r) => path(r.request()) === "/v1/workspaces" && r.request().method() === "GET");
  await page.goto(`${server.url}/#/w/other/f/notes.md`);
  await page.getByRole("heading", { name: "Notes of other" }).waitFor();
  await listed;
  gate.release();
}

const workspacesCount = (page: Page) => page.locator(".sidebar .nav-item", { hasText: "Workspaces" }).locator(".count");
const stillThere = async (page: Page) => {
  expect(new URL(page.url()).hash).toBe("#/w/other/f/notes.md");
  expect(await page.getByRole("heading", { name: "Notes of other" }).count()).toBe(1);
};

test("WEB-4: an admin's change that ends on another page shows in the sidebar there, and that page stays", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    const pinned = page.locator(".sidebar .nav-group .nav-name");
    expect(await pinned.allTextContents()).toEqual(["Team"]);

    // Renamed in Settings
    await page.goto(`${server.url}/#/w/team?tab=settings`);
    await page.locator("#s-name").fill("Team, renamed");
    await heldWrite(page, (r) => r.method() === "PATCH" && path(r) === "/v1/workspaces/team", () => page.locator(".settings-form button", { hasText: "Save" }).first().click());
    await page.locator(".sidebar .nav-group .nav-name", { hasText: "Team, renamed" }).waitFor();
    await stillThere(page);

    // Archived: one workspace fewer
    const before = Number(await workspacesCount(page).textContent());
    await page.goto(`${server.url}/#/w/team?tab=settings`);
    await page.locator(".danger-zone button", { hasText: "Archive" }).waitFor();
    await heldWrite(page, (r) => r.method() === "PUT" && path(r) === "/v1/admin/workspaces/team/archived", () => page.locator(".danger-zone button", { hasText: "Archive" }).click());
    await page.waitForFunction((n) => (globalThis as unknown as { document: { querySelector(s: string): { textContent: string } | null } }).document.querySelector(".sidebar .nav-item .count")?.textContent === String(n), before - 1);
    await stillThere(page);

    // Brought back
    await page.goto(`${server.url}/#/w/team`);
    await page.getByRole("button", { name: "Unarchive" }).waitFor();
    await heldWrite(page, (r) => r.method() === "DELETE" && path(r) === "/v1/admin/workspaces/team/archived", () => page.getByRole("button", { name: "Unarchive" }).click());
    await page.waitForFunction((n) => (globalThis as unknown as { document: { querySelector(s: string): { textContent: string } | null } }).document.querySelector(".sidebar .nav-item .count")?.textContent === String(n), before);
    await stillThere(page);

    // Created from the home: it doesn't take the person to it
    await page.goto(`${server.url}/#/?new=1`);
    await page.locator("#new-name").fill("Fresh");
    await heldWrite(page, (r) => r.method() === "POST" && path(r) === "/v1/workspaces", () => page.locator(".new-ws button", { hasText: "Create" }).click());
    await page.waitForFunction((n) => (globalThis as unknown as { document: { querySelector(s: string): { textContent: string } | null } }).document.querySelector(".sidebar .nav-item .count")?.textContent === String(n), before + 1);
    await stillThere(page);
    expect((await server.call(server.adminToken, "GET", "/v1/workspaces/fresh")).status).toBe(200);
    // What it said goes with the next page drawn, not on top of this one
    expect(await page.locator(".notice.ok").count()).toBe(0);
  } finally {
    await page.close();
  }
}, 40_000);

test("WEB-4: an admin's change that fails on another page says so on the next page drawn", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/?new=1`);
    await page.locator("#new-name").fill("Other");
    await heldWrite(page, (r) => r.method() === "POST" && path(r) === "/v1/workspaces", () => page.locator(".new-ws button", { hasText: "Create" }).click());
    await Bun.sleep(300);
    await stillThere(page);
    await page.goto(`${server.url}/#/w/team`);
    await page.locator(".notice.fail", { hasText: "other" }).waitFor();
  } finally {
    await page.close();
  }
}, 30_000);

test("WEB-5: an image comes down once, open on its own or in a page", async () => {
  // Each in a browser of its own, with nothing kept from before
  const fresh = async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const bytes: string[] = [];
    page.on("request", (r) => {
      const u = new URL(r.url());
      if (u.pathname === "/v1/workspaces/pics/files/pic.png" && !u.searchParams.has("meta")) bytes.push(u.search);
    });
    await signIn(page, ana.token);
    return { context, page, bytes };
  };
  let { context, page, bytes } = await fresh();
  try {
    await page.goto(`${server.url}/#/w/pics/f/pic.png`);
    await page.waitForFunction(() => {
      const img = (globalThis as unknown as { document: { querySelector(s: string): { complete: boolean; naturalWidth: number } | null } }).document.querySelector(".file-view .image img");
      return !!img && img.complete && img.naturalWidth === 1;
    });
    expect(bytes).toHaveLength(1);
    expect(await page.locator(".file-head .size").textContent()).toBe("70 B");

    await context.close();
    ({ context, page, bytes } = await fresh());
    await page.goto(`${server.url}/#/w/pics/f/page.md`);
    await page.getByRole("heading", { name: "A page" }).waitFor();
    await page.waitForFunction(() => {
      const img = (globalThis as unknown as { document: { querySelector(s: string): { complete: boolean; naturalWidth: number } | null } }).document.querySelector(".md img.md-image");
      return !!img && img.complete && img.naturalWidth === 1;
    });
    expect(bytes).toHaveLength(1);
  } finally {
    await context.close();
  }
}, 30_000);

/** The calls to the API that going from one file of a workspace to another makes, and how long it takes to show */
async function fileToFile(page: Page): Promise<{ calls: string[]; ms: number }> {
  await page.goto(`${server.url}/#/w/team/f/README.md`);
  await page.getByRole("heading", { name: "Inside team" }).waitFor();
  await Bun.sleep(200);
  const calls: string[] = [];
  const listen = (r: Request) => {
    if (path(r).startsWith("/v1/") && path(r) !== "/v1/events") calls.push(`${r.method()} ${path(r)}`);
  };
  page.on("request", listen);
  const t0 = performance.now();
  await page.goto(`${server.url}/#/w/team/f/notes.md`);
  await page.getByRole("heading", { name: "Notes of team" }).waitFor();
  const ms = performance.now() - t0;
  await Bun.sleep(200);
  page.off("request", listen);
  return { calls: calls.sort(), ms };
}

test("SRV-3: from one file to another of the same workspace, no list of workspaces, with 1 or with 100", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page, ana.token);
    const few = await fileToFile(page);
    expect(few.calls.filter((c) => c === "GET /v1/workspaces")).toEqual([]);
    for (let i = 0; i < 100; i++) {
      const slug = `many-${i}`;
      await server.call(server.adminToken, "POST", "/v1/workspaces", { slug });
      await server.call(server.adminToken, "PUT", `/v1/workspaces/${slug}/members/ana@example.org`, { role: "reader" });
    }
    await page.reload();
    await page.locator(".sidebar .nav-item .count", { hasText: "104" }).waitFor();
    const many = await fileToFile(page);
    // The same calls, none of them about the other workspaces
    expect(many.calls).toEqual(few.calls);
    console.log(`file to file: ${few.calls.length} calls (${few.calls.join(", ")}); ${few.ms.toFixed(0)} ms with 4 workspaces, ${many.ms.toFixed(0)} ms with 104`);
    // Another workspace, or the home: the list is read again, in the background, once
    const listed = page.waitForRequest((r) => path(r) === "/v1/workspaces");
    await page.goto(`${server.url}/#/w/other`);
    await listed;
  } finally {
    await page.close();
  }
}, 60_000);

test("on a phone, the home's filter reads whole, with New workspace or without", async () => {
  for (const token of [server.adminToken, ana.token]) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await signIn(page, token);
      const filter = page.locator("#home-filter");
      await filter.waitFor();
      const fits = await filter.evaluate((el) => {
        const input = el as unknown as { placeholder: string; clientWidth: number; ownerDocument: { defaultView: { getComputedStyle(e: unknown): { font: string; paddingLeft: string; paddingRight: string } }; createElement(t: string): { getContext(k: string): { font: string; measureText(t: string): { width: number } } } } };
        const style = input.ownerDocument.defaultView.getComputedStyle(input);
        const ctx = input.ownerDocument.createElement("canvas").getContext("2d");
        ctx.font = style.font;
        const room = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return { text: ctx.measureText(input.placeholder).width, room };
      });
      expect(fits.text).toBeLessThanOrEqual(fits.room);
      // The filter has a row of its own under the title and the button, as wide as the page
      const box = (await filter.boundingBox())!;
      const title = (await page.getByRole("heading", { name: "Workspaces", exact: true }).boundingBox())!;
      expect(box.width).toBeGreaterThan(330);
      expect(box.y).toBeGreaterThan(title.y + title.height);
      if (token === server.adminToken) {
        const button = (await page.getByRole("button", { name: "New workspace" }).boundingBox())!;
        expect(button.y + button.height).toBeLessThanOrEqual(box.y);
      }
    } finally {
      await page.close();
    }
  }
}, 30_000);
