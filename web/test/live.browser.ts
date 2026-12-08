// The web app up to date by itself, in a real browser (headless Chromium): someone else's change comes in where it is
// seen without losing the scroll, the focus or what is typed, and marked New; the file being edited is never touched;
// who is here shows in the five places of the mockup; a folder's line comes in on its tile; one connection per browser
// however many tabs; a cut or a hidden tab catches up; and a session closed elsewhere signs out.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number };
let bea: { token: string; id: number };

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  ana = server.person("ana@example.org", "Ana Ruiz");
  bea = server.person("bea@example.org", "Bea Marín");
  expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug: "team", name: "Team", category: "Clients" })).status).toBe(201);
  expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug: "other", name: "Other", category: "Clients" })).status).toBe(201);
  for (const [ws, who] of [["team", "ana"], ["team", "bea"], ["other", "ana"]]) {
    await server.call(server.adminToken, "PUT", `/v1/workspaces/${ws}/members/${who}@example.org`, { role: "editor" });
  }
  await write(bea.token, "team", "notes/plan.md", "# Plan\n\nOne line.\n");
  await write(bea.token, "team", "README.md", "# Team\n");
});

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

/** A write from someone else: through the API, as their CLI or agent would. */
async function write(token: string, ws: string, path: string, content: string, message = `Write ${path}`) {
  const meta = await server.call(token, "GET", `/v1/workspaces/${ws}/files/${path}?meta=1`);
  const r = await server.call(token, "POST", `/v1/workspaces/${ws}/changes`, {
    baseCommit: null,
    client: "fontego",
    message,
    ops: [{ op: "put", path, content, baseHash: meta.status === 200 ? meta.data.hash : null }],
  });
  expect(r.status).toBe(201);
}

/** A browser (its own cookies, locks and channels) signed in as someone, with one tab at `at`. */
async function signedIn(token: string, at = "#/"): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const code = await server.call(token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
  if (at !== "#/") await page.goto(`${server.url}/${at}`);
  const id = await userOf(token);
  await waitFor(() => server.ctx.live.streams.count(id, "person") > 0, "the page to listen");
  return { context, page };
}

/** Whose a token is: the server says */
const userOf = (token: string) => server.ctx.identity.authenticate(new Request(server.url, { headers: { authorization: `Bearer ${token}` } })).then((p) => p!.user.id);

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, ms = 6000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

test("a change on Activity comes in on top, marked New; the filters and the scroll stay", async () => {
  const { context, page } = await signedIn(ana.token, "#/activity");
  try {
    await page.locator(".commits > li").first().waitFor();
    await page.locator("#f-kind").selectOption("people");
    await page.locator("#f-kind").focus();
    const before = await page.locator(".commits > li").count();
    await write(bea.token, "team", "notes/live.md", "now\n", "Add the live notes");
    const row = page.locator(".commits > li.fresh", { hasText: "Add the live notes" });
    await row.waitFor();
    expect(await row.locator(".badge.new").textContent()).toBe("New");
    expect(await page.locator(".commits > li").count()).toBe(before + 1);
    expect(await page.locator("#f-kind").inputValue()).toBe("people");
    expect(String(await page.evaluate("document.activeElement && document.activeElement.id"))).toBe("f-kind");
    // What was there before isn't new
    expect(await page.locator(".commits > li.fresh").count()).toBe(1);
  } finally {
    await context.close();
  }
}, 30_000);

test("the home: each card takes its last change in place; the filter keeps what is typed and the focus", async () => {
  const { context, page } = await signedIn(ana.token);
  try {
    const filter = page.locator("#home-filter");
    await filter.fill("tea");
    await filter.focus();
    await write(bea.token, "team", "notes/home.md", "home\n");
    await page.locator(".card", { hasText: "Team" }).getByText("Updated just now by Bea Marín").waitFor();
    expect(await filter.inputValue()).toBe("tea");
    expect(String(await page.evaluate("document.activeElement && document.activeElement.id"))).toBe("home-filter");
  } finally {
    await context.close();
  }
}, 30_000);

test("the open folder and the open file come up to date where they are", async () => {
  const { context, page } = await signedIn(ana.token, "#/w/team/f/notes");
  try {
    await page.locator(".tile-card", { hasText: "plan.md" }).waitFor();
    await write(bea.token, "team", "notes/brand-new.md", "new\n");
    await page.locator(".tile-card", { hasText: "brand-new.md" }).waitFor();
    // A file being read gets its new version in place
    await page.goto(`${server.url}/#/w/team/f/notes/plan.md`);
    await page.getByText("One line.").waitFor();
    await write(bea.token, "team", "notes/plan.md", "# Plan\n\nTwo lines now.\n");
    await page.getByText("Two lines now.").waitFor();
    // Deleted while it is read: the notice at the top says so, and what was read stays
    await page.goto(`${server.url}/#/w/team/f/notes/brand-new.md`);
    await page.locator(".file-view .file-name", { hasText: "brand-new.md" }).waitFor();
    const meta = await server.call(bea.token, "GET", "/v1/workspaces/team/files/notes/brand-new.md?meta=1");
    const r = await server.call(bea.token, "DELETE", "/v1/workspaces/team/files/notes/brand-new.md", { baseHash: meta.data.hash });
    expect(r.status).toBe(201);
    await page.locator(".notice", { hasText: "Bea Marín deleted brand-new.md just now." }).waitFor();
    expect(await page.locator(".file-view .file-name").textContent()).toBe("brand-new.md");
    await page.getByRole("link", { name: "Back to the folder" }).click();
    await page.locator(".tile-card", { hasText: "plan.md" }).waitFor();
    expect(await page.locator(".tile-card", { hasText: "brand-new.md" }).count()).toBe(0);
  } finally {
    await context.close();
  }
}, 30_000);

test("the line of a top folder, set or taken away elsewhere, shows on its tile where it is; after a cut too", async () => {
  const { context, page } = await signedIn(ana.token, "#/w/team");
  try {
    const notes = page.locator(".tile-card", { hasText: "notes" });
    await notes.waitFor();
    expect(await notes.locator(".tile-desc").count()).toBe(0);
    expect((await server.call(server.adminToken, "PUT", "/v1/workspaces/team/folders/notes", { description: "Plans and minutes" })).status).toBe(200);
    await notes.locator(".tile-desc", { hasText: "Plans and minutes" }).waitFor();
    // Taken away while the line is down: it goes when the page listens again
    server.ctx.live.streams.end(ana.id);
    expect((await server.call(server.adminToken, "DELETE", "/v1/workspaces/team/folders/notes")).status).toBe(200);
    await notes.locator(".tile-desc").waitFor({ state: "detached" });
    expect(new URL(page.url()).hash).toBe("#/w/team");
  } finally {
    await context.close();
  }
}, 30_000);

test("the file being edited is never touched: the notice at the top says someone changed it, and saving merges", async () => {
  await write(bea.token, "team", "notes/edit.md", "first\nsecond\nthird\n");
  const { context, page } = await signedIn(ana.token, "#/w/team/f/notes/edit.md");
  try {
    await page.getByRole("button", { name: "Edit" }).click();
    const text = page.locator("#edit-text");
    await text.waitFor();
    await text.fill("first, by Ana\nsecond\nthird\n");
    await text.press("End");
    await write(bea.token, "team", "notes/edit.md", "first\nsecond\nthird, by Bea\n");
    await page.locator(".notice", { hasText: "Bea Marín changed edit.md while you were editing it" }).waitFor();
    expect(await text.inputValue()).toBe("first, by Ana\nsecond\nthird\n");
    expect(String(await page.evaluate("document.activeElement && document.activeElement.id"))).toBe("edit-text");
    await page.keyboard.press("Control+s");
    await page.getByText("together with what someone else changed in it meanwhile").waitFor();
    const now = await server.call(ana.token, "GET", "/v1/workspaces/team/files/notes/edit.md");
    expect(now.data).toBe("first, by Ana\nsecond\nthird, by Bea\n");
  } finally {
    await context.close();
  }
}, 30_000);

test("who is here, in the five places; gone when they leave or close the tab", async () => {
  // Carl only reads: what shows of him is his tab. Bea also writes, and edits.
  const carl = server.person("carl@example.org", "Carl Soler");
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/members/carl@example.org", { role: "reader" });
  const anaSide = await signedIn(ana.token, "#/w/team");
  const page = anaSide.page;
  try {
    await page.getByRole("button", { name: "Pin" }).click();
    const carlSide = await signedIn(carl.token, "#/w/team");
    // Header, About and the pinned workspace's dot
    const head = page.locator(".ws-meta .here");
    await head.filter({ hasText: "Carl Soler" }).waitFor();
    expect(await head.textContent()).toMatch(/^Here now: .*Carl Soler/);
    const about = page.locator(".blk-here");
    await about.getByText("reading in the web").waitFor();
    expect(await about.locator("h2").textContent()).toBe("Here now");
    await page.locator(".nav-item", { hasText: "Team" }).locator(".live-dot:not([hidden])").waitFor();
    // Bea opens the editor: an editor open says more than what she wrote a moment ago
    const beaSide = await signedIn(bea.token, "#/w/team/f/notes/plan.md");
    await beaSide.page.getByRole("button", { name: "Edit" }).click();
    await about.getByText("editing notes/plan.md in the web").waitFor();
    // The home: the card and the line under the title
    await page.goto(`${server.url}/#/`);
    await page.locator(".card", { hasText: "Team" }).locator(".card-live", { hasText: "2 here now" }).waitFor();
    await page.getByText("people working in 1 right now").waitFor();
    // Activity: who is working now, and where
    await page.goto(`${server.url}/#/activity`);
    const working = page.locator(".here-list");
    await working.getByText("Carl Soler").waitFor();
    expect(await working.textContent()).toContain("in Team");
    // Bea's agent writes: it shows apart, with the agent's mark
    await fetch(`${server.url}/v1/workspaces/team/changes`, {
      method: "POST",
      headers: { authorization: `Bearer ${bea.token}`, "content-type": "application/json", "fontego-agent": "claude-code" },
      body: JSON.stringify({ baseCommit: null, client: "fontego", message: "By the agent", ops: [{ op: "put", path: "clients/harbor-cafe/menu.md", content: "x", baseHash: null }] }),
    });
    await working.locator(".agent-mark", { hasText: "Bea's agent" }).waitFor();
    // Carl goes to another page: he is no longer in the workspace
    await carlSide.page.goto(`${server.url}/#/people`);
    await waitFor(async () => !(await working.textContent())?.includes("Carl Soler"), "Carl's tab to leave");
    // Back in the workspace, then the tab closed: gone at once
    await carlSide.page.goto(`${server.url}/#/w/team`);
    await working.getByText("Carl Soler").waitFor();
    await carlSide.page.close(); // as the person closing the tab: the page hides, and says so on its way out
    await waitFor(async () => !(await working.textContent())?.includes("Carl Soler"), "Carl's closed tab to go");
    await carlSide.context.close();
    await beaSide.context.close();
  } finally {
    await anaSide.context.close();
  }
}, 40_000);

test("one connection per browser, however many tabs; when its tab closes, another takes over", async () => {
  const { context, page } = await signedIn(ana.token);
  try {
    const second = await context.newPage();
    await second.goto(`${server.url}/#/activity`);
    await second.getByRole("heading", { name: "Activity" }).waitFor();
    const third = await context.newPage();
    await third.goto(`${server.url}/#/w/team`);
    await third.locator(".ws-left").waitFor();
    await Bun.sleep(300);
    expect(server.ctx.live.streams.count(ana.id, "person")).toBe(1);
    // Every tab hears, from the one that listens
    await write(bea.token, "team", "notes/tabs.md", "tabs\n", "For every tab");
    await second.locator(".commits > li.fresh", { hasText: "For every tab" }).waitFor();
    await page.close(); // the one that had the connection
    await waitFor(() => server.ctx.live.streams.count(ana.id, "person") === 1, "another tab to take over");
    await write(bea.token, "team", "notes/tabs2.md", "tabs\n", "After the first tab closed");
    await second.locator(".commits > li.fresh", { hasText: "After the first tab closed" }).waitFor();
  } finally {
    await context.close();
  }
}, 30_000);

test("after a cut, what happened meanwhile comes in, marked New", async () => {
  const { context, page } = await signedIn(ana.token, "#/activity");
  try {
    await page.locator(".commits > li").first().waitFor();
    server.ctx.live.streams.end(ana.id);
    await write(bea.token, "team", "notes/cut.md", "while cut\n", "Written during the cut");
    await page.locator(".commits > li.fresh", { hasText: "Written during the cut" }).waitFor();
    await waitFor(() => server.ctx.live.streams.count(ana.id, "person") === 1, "the page to listen again");
  } finally {
    await context.close();
  }
}, 30_000);

test("a hidden tab doesn't draw; seen again, it catches up", async () => {
  const { context, page } = await signedIn(ana.token, "#/activity");
  try {
    await page.locator(".commits > li").first().waitFor();
    // As when the person switches to another tab, and back
    const setHidden = (hidden: boolean) =>
      page.evaluate(`
        Object.defineProperty(document, "hidden", { configurable: true, get: () => ${hidden} });
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "${hidden ? "hidden" : "visible"}" });
        document.dispatchEvent(new Event("visibilitychange"));
      `);
    await setHidden(true);
    await write(bea.token, "team", "notes/hidden.md", "x\n", "While nobody looked");
    await Bun.sleep(800);
    expect(await page.locator(".commits > li", { hasText: "While nobody looked" }).count()).toBe(0);
    await setHidden(false);
    await page.locator(".commits > li.fresh", { hasText: "While nobody looked" }).waitFor();
  } finally {
    await context.close();
  }
}, 30_000);

test("a session closed elsewhere: the page goes to sign in", async () => {
  const { context, page } = await signedIn(ana.token, "#/activity");
  try {
    const sessions = await server.call(server.adminToken, "GET", "/v1/admin/sessions?user=ana@example.org");
    // Her browsers' sessions; her CLI's stays, for the tests that follow
    for (const s of sessions.data.sessions.filter((x: any) => x.kind === "web")) await server.call(server.adminToken, "DELETE", `/v1/admin/sessions/${s.id}`);
    server.ctx.live.streams.heartbeat(); // what the next beat does by itself
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  } finally {
    await context.close();
  }
}, 30_000);

test("taken out of the workspace being looked at: the page says it isn't there for them any more", async () => {
  const { context, page } = await signedIn(ana.token, "#/w/other");
  try {
    await page.locator(".ws-left").waitFor();
    await server.call(server.adminToken, "PATCH", "/v1/workspaces/other", { name: "Other, renamed" });
    await page.getByRole("heading", { name: "Other, renamed" }).waitFor();
    expect(await page.locator(".nav-item", { hasText: "Workspaces" }).locator(".count").textContent()).toBe("2");
    await server.call(server.adminToken, "DELETE", "/v1/workspaces/other/members/ana@example.org");
    await page.getByText("There is no workspace “other”, or you are not one of its members.").waitFor();
    expect(await page.locator(".nav-item", { hasText: "Workspaces" }).locator(".count").textContent()).toBe("1");
  } finally {
    await server.call(server.adminToken, "PUT", "/v1/workspaces/other/members/ana@example.org", { role: "editor" });
    await context.close();
  }
}, 30_000);

test("a pin made elsewhere (fontego pin, another browser) shows in the open page's sidebar, and goes when unpinned", async () => {
  const { context, page } = await signedIn(ana.token, "#/activity");
  try {
    await page.locator(".commits > li").first().waitFor();
    const pinned = () => page.locator(".nav-group .nav-name").allTextContents();
    // What earlier tests pinned goes first, as `fontego preferences reset pinned` would: that too comes in by itself
    expect((await server.call(ana.token, "DELETE", "/v1/me/preferences/pinned")).status).toBe(200);
    await waitFor(async () => (await pinned()).length === 0, "the pins to go");
    // As `fontego pin team` does, with Ana's CLI session
    expect((await server.call(ana.token, "PUT", "/v1/me/preferences/pinned/team")).status).toBe(200);
    await page.locator(".nav-group .nav-name", { hasText: "Team" }).waitFor();
    expect(await page.getByRole("heading", { level: 1, name: "Activity" }).count()).toBe(1); // the page stays where it was
    expect((await server.call(ana.token, "DELETE", "/v1/me/preferences/pinned/team")).status).toBe(200);
    await waitFor(async () => (await pinned()).length === 0, "the pin to go");
  } finally {
    await context.close();
  }
}, 30_000);

test("People open: an account added, renamed or removed elsewhere comes and goes in place; the filter stays", async () => {
  const { context, page } = await signedIn(server.adminToken, "#/people");
  try {
    const rows = page.locator(".people-table tbody tr");
    await rows.first().waitFor();
    await page.locator("#people-filter").fill("example.org");
    const before = await rows.count();
    // As `fontego admin users add` and `remove` would, from a terminal
    const added = await server.call(server.adminToken, "POST", "/v1/admin/users", { email: "gus@example.org", name: "Gus" });
    expect(added.status).toBe(201);
    await rows.filter({ hasText: "gus@example.org" }).waitFor();
    expect(await rows.count()).toBe(before + 1);
    await expect(page.locator("#people-filter").inputValue()).resolves.toBe("example.org");
    await server.call(server.adminToken, "PATCH", `/v1/admin/users/${added.data.id}`, { name: "Gus Pérez" });
    await rows.filter({ hasText: "Gus Pérez" }).waitFor();
    await server.call(server.adminToken, "DELETE", `/v1/admin/users/${added.data.id}`, { confirm: true });
    await waitFor(async () => (await rows.filter({ hasText: "gus@example.org" }).count()) === 0, "the removed account to go");
    expect(await rows.count()).toBe(before);
  } finally {
    await context.close();
  }
}, 30_000);

test("a person's page open: their account changed elsewhere shows, unless something is being typed there", async () => {
  const { context, page } = await signedIn(server.adminToken, `#/people/${bea.id}`);
  try {
    await page.getByRole("heading", { level: 1, name: "Bea Marín" }).waitFor();
    await server.call(server.adminToken, "PATCH", `/v1/admin/users/${bea.id}`, { name: "Bea Marín Gil" });
    await page.getByRole("heading", { level: 1, name: "Bea Marín Gil" }).waitFor();
    // Typing her new email: another change elsewhere leaves the form as it is
    await page.locator("#edit-email").fill("bea.gil@example.org");
    await server.call(bea.token, "PATCH", "/v1/me", { name: "Bea" });
    await Bun.sleep(500);
    await expect(page.locator("#edit-email").inputValue()).resolves.toBe("bea.gil@example.org");
    expect(await page.getByRole("heading", { level: 1, name: "Bea Marín Gil" }).count()).toBe(1);
  } finally {
    await server.call(bea.token, "PATCH", "/v1/me", { name: "Bea Marín" });
    await context.close();
  }
}, 30_000);
