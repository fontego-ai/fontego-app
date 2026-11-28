// In a real browser: the preferences that follow a person (pins, grid or tree), what a browser kept before going up
// once, a change shown at once and taken back when the API refuses it, the lines of the top folders, and the
// categories as a list or as free text.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number };

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  ana = server.person("ana@example.org", "Ana");
  for (const [slug, category] of [["alpha", "Projects"], ["beta", "Clients"], ["gamma", "Internal"]] as const) {
    expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug, name: slug.toUpperCase(), category })).status).toBe(201);
    await server.call(server.adminToken, "PUT", `/v1/workspaces/${slug}/members/ana@example.org`, { role: slug === "alpha" ? "admin" : "reader" });
  }
  const written = await server.call(server.adminToken, "POST", "/v1/workspaces/alpha/changes", {
    baseCommit: null,
    ops: [
      { op: "put", path: "clients/acme.md", content: "# Acme\n", baseHash: null },
      { op: "put", path: "recipes/bread.md", content: "# Bread\n", baseHash: null },
      { op: "put", path: "old/x.md", content: "x\n", baseHash: null },
      { op: "put", path: ".agents/skill.md", content: "s\n", baseHash: null },
    ],
  });
  expect(written.status).toBe(201);
});

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

async function signIn(page: Page, token = ana.token) {
  page.setDefaultTimeout(4000);
  const code = await server.call(token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
}

const prefs = async () => Object.fromEntries(((await server.call(ana.token, "GET", "/v1/me/preferences")).data.preferences as any[]).map((p) => [p.key, p]));
/** Waits until what `read` gives is `want` (the API answers after the page changed), or fails with what it gave last. */
async function until<T>(read: () => Promise<T>, want: T, ms = 3000) {
  const end = Date.now() + ms;
  let last: T = await read();
  while (!Bun.deepEquals(last, want) && Date.now() < end) {
    await Bun.sleep(50);
    last = await read();
  }
  expect(last).toEqual(want);
}
const pinnedInSidebar = (page: Page) => page.locator(".nav-group .nav-name").allTextContents();
const refuse = (page: Page, pattern: string) =>
  page.route(pattern, (route) =>
    route.request().method() === "GET"
      ? route.fallback()
      : route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "boom", message: "The server broke." } }) }),
  );

test("what this browser kept goes up once, if the API has none, and then the API decides", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    // A browser from before: its pins (one of a workspace she no longer sees) and the tree
    await page.goto(`${server.url}/#/login`);
    await page.evaluate((id) => {
      localStorage.setItem(`fontego-pinned-${id}`, JSON.stringify(["beta", "nowhere", "beta"]));
      localStorage.setItem(`fontego-explorer-${id}`, JSON.stringify("tree"));
      localStorage.setItem("fontego-pinned-999", JSON.stringify(["alpha"])); // someone else's, untouched
    }, ana.id);
    await signIn(page);
    await page.locator(".nav-group .nav-name", { hasText: "BETA" }).waitFor();
    const p = await prefs();
    expect([p.pinned.value, p.pinned.set, p.filesView.value, p.filesView.set]).toEqual([["beta"], true, "tree", true]);
    expect(await page.evaluate((id) => [localStorage.getItem(`fontego-pinned-${id}`), localStorage.getItem(`fontego-explorer-${id}`), localStorage.getItem("fontego-pinned-999")], ana.id)).toEqual([
      null,
      null,
      '["alpha"]',
    ]);

    // Another old browser later: the API has them already, so its own are dropped, not sent
    await page.evaluate((id) => localStorage.setItem(`fontego-pinned-${id}`, JSON.stringify(["gamma"])), ana.id);
    await page.reload();
    await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
    await page.locator(".nav-group .nav-name").first().waitFor();
    expect(await pinnedInSidebar(page)).toEqual(["BETA"]);
    expect((await prefs()).pinned.value).toEqual(["beta"]);
    expect(await page.evaluate((id) => localStorage.getItem(`fontego-pinned-${id}`), ana.id)).toBeNull();
  } finally {
    await context.close();
    await server.call(ana.token, "DELETE", "/v1/me/preferences/pinned");
    await server.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
  }
}, 20_000);

test("more old pins than the API takes go up as many as it takes, and the view goes up all the same", async () => {
  const cy = server.person("cy@example.org", "Cy");
  const slugs = Array.from({ length: 52 }, (_, i) => `many-${String(i).padStart(2, "0")}`);
  for (const slug of slugs) {
    await server.call(server.adminToken, "POST", "/v1/workspaces", { slug });
    await server.call(server.adminToken, "PUT", `/v1/workspaces/${slug}/members/cy@example.org`, { role: "reader" });
  }
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(`${server.url}/#/login`);
    await page.evaluate(
      ({ id, slugs }) => {
        localStorage.setItem(`fontego-pinned-${id}`, JSON.stringify(slugs));
        localStorage.setItem(`fontego-explorer-${id}`, JSON.stringify("tree"));
      },
      { id: cy.id, slugs },
    );
    await signIn(page, cy.token);
    await page.locator(".nav-group .nav-name").first().waitFor();
    const p = Object.fromEntries(((await server.call(cy.token, "GET", "/v1/me/preferences")).data.preferences as any[]).map((x) => [x.key, x.value]));
    expect(p.pinned).toEqual(slugs.slice(0, 50));
    expect(p.filesView).toBe("tree");
    expect(await page.evaluate((id) => [localStorage.getItem(`fontego-pinned-${id}`), localStorage.getItem(`fontego-explorer-${id}`)], cy.id)).toEqual([null, null]);
  } finally {
    await context.close();
  }
}, 30_000);

test("after connecting a CLI on this browser, the next page has her preferences", async () => {
  await server.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: "tree" });
  await server.call(ana.token, "PUT", "/v1/me/preferences/pinned/gamma");
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await signIn(page);
    // A page load straight into connecting a device: only who is signed in comes in
    await page.goto(`${server.url}/#/device`);
    await page.reload();
    await page.getByRole("heading", { name: "Connect a device" }).waitFor();
    await page.evaluate('location.hash = "#/w/alpha"');
    await page.locator(".explorer-tree").waitFor();
    expect(await pinnedInSidebar(page)).toEqual(["GAMMA"]);
  } finally {
    await context.close();
    await server.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
    await server.call(ana.token, "DELETE", "/v1/me/preferences/pinned");
  }
}, 20_000);

test("a pin shows at once, follows her to another browser, and goes back with a notice when the API refuses it", async () => {
  const first = await browser.newContext();
  const page = await first.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/w/alpha`);
    const pin = page.locator(".ws-tools button", { hasText: /^Pin/ });
    await pin.click();
    await page.locator(".nav-group .nav-name", { hasText: "ALPHA" }).waitFor();
    expect(await pin.getAttribute("aria-pressed")).toBe("true");
    await until(async () => (await prefs()).pinned.value, ["alpha"]);

    // Another browser, signed in as her: the same pin
    const second = await browser.newContext();
    try {
      const other = await second.newPage();
      await signIn(other);
      await other.locator(".nav-group .nav-name", { hasText: "ALPHA" }).waitFor();
    } finally {
      await second.close();
    }

    // The API refuses: back as it was, and the notice at the top says why
    await refuse(page, "**/v1/me/preferences/pinned/beta");
    await page.goto(`${server.url}/#/w/beta`);
    const betaPin = page.locator(".ws-tools button", { hasText: /^Pin/ });
    await betaPin.click();
    await page.locator(".notice.fail", { hasText: "Couldn't pin BETA: The server broke." }).waitFor();
    expect(await betaPin.textContent()).toBe("Pin");
    expect(await betaPin.getAttribute("aria-pressed")).toBe("false");
    expect(await pinnedInSidebar(page)).toEqual(["ALPHA"]);
    expect((await prefs()).pinned.value).toEqual(["alpha"]);
  } finally {
    await first.close();
    await server.call(ana.token, "DELETE", "/v1/me/preferences/pinned");
  }
}, 20_000);

test("grid or tree is kept by the API, and taken back with a notice when it refuses", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/w/alpha`);
    await page.locator(".view-switch button", { hasText: "Tree" }).click();
    await page.locator(".explorer-tree").waitFor();
    await until(async () => (await prefs()).filesView.value, "tree");
    await page.reload();
    await page.locator(".explorer-tree").waitFor();
    expect(await page.locator(".view-switch button", { hasText: "Tree" }).getAttribute("aria-pressed")).toBe("true");

    await refuse(page, "**/v1/me/preferences/filesView");
    await page.locator(".view-switch button", { hasText: "Grid" }).click();
    await page.locator(".notice.fail", { hasText: "Couldn't keep the grid view: The server broke." }).waitFor();
    await page.locator(".explorer-tree").waitFor();
    expect(await page.locator(".view-switch button", { hasText: "Tree" }).getAttribute("aria-pressed")).toBe("true");
    expect((await prefs()).filesView.value).toBe("tree");
  } finally {
    await context.close();
    await server.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
  }
}, 20_000);

test("Top folders: a line for each folder, on its tile; a line whose folder is gone can be removed", async () => {
  await server.call(server.adminToken, "PUT", "/v1/workspaces/alpha/folders/old", { description: "Things from before." });
  const hash = (await server.call(server.adminToken, "GET", "/v1/workspaces/alpha/files/old/x.md?meta=1")).data.hash;
  await server.call(server.adminToken, "POST", "/v1/workspaces/alpha/changes", { baseCommit: null, ops: [{ op: "delete", path: "old/x.md", baseHash: hash }] });
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/w/alpha?tab=settings`);
    const section = page.locator("section.admin-section", { has: page.getByRole("heading", { name: "Top folders" }) });
    await section.waitFor();
    // The top folders, not the hidden one; the gone one apart
    expect(await section.locator(".folders-form .setting code").allTextContents()).toEqual(["clients/", "recipes/"]);
    expect(await section.locator(".gone-folders li").allTextContents()).toEqual(["old/ Things from before.Remove"]);
    expect(await section.locator(".cli-line").textContent()).toBe('In the terminal: fontego workspace folders set alpha FOLDER "WHAT GOES IN IT"');

    await section.getByLabel("clients/").fill("One folder per client: context, meetings and proposals.");
    await section.getByLabel("recipes/").fill("What we bake, one file each.");
    await section.getByRole("button", { name: "Save" }).click();
    await page.locator(".notice.ok", { hasText: "Folder descriptions saved." }).waitFor();
    const lines = Object.fromEntries(((await server.call(ana.token, "GET", "/v1/workspaces/alpha/folders")).data.folders as any[]).map((f) => [f.path, f.description]));
    expect(lines).toEqual({ ".agents": null, clients: "One folder per client: context, meetings and proposals.", recipes: "What we bake, one file each.", old: "Things from before." });

    // On the tiles of the grid
    const tile = page.locator(".tile-card", { hasText: "clients" });
    await tile.locator(".tile-desc").waitFor();
    expect(await tile.locator(".tile-desc").textContent()).toBe("One folder per client: context, meetings and proposals.");
    expect(await tile.locator(".tile-desc").getAttribute("title")).toBe("One folder per client: context, meetings and proposals.");

    // Emptied, a line goes; the gone one is removed
    await page.locator("section.admin-section", { has: page.getByRole("heading", { name: "Top folders" }) }).getByLabel("recipes/").fill("");
    await page.getByRole("button", { name: "Save" }).last().click();
    await page.locator(".notice.ok", { hasText: "Saved what goes in recipes/." }).waitFor();
    await page.locator(".gone-folders").getByRole("button", { name: "Remove" }).click();
    await page.locator(".notice.ok", { hasText: "The line of old/ is gone." }).waitFor();
    expect(await page.locator(".gone-folders").count()).toBe(0);
    expect(((await server.call(ana.token, "GET", "/v1/workspaces/alpha/folders")).data.folders as any[]).map((f) => f.path)).toEqual([".agents", "clients", "recipes"]);

    // When one fails, it says which were saved
    await refuse(page, "**/v1/workspaces/alpha/folders/recipes");
    const again = page.locator("section.admin-section", { has: page.getByRole("heading", { name: "Top folders" }) });
    await again.getByLabel("clients/").fill("Clients.");
    await again.getByLabel("recipes/").fill("Recipes.");
    await again.getByRole("button", { name: "Save" }).click();
    await page.locator(".notice.fail", { hasText: "Saved clients/; couldn't save recipes/: The server broke." }).waitFor();
  } finally {
    await page.close();
  }
}, 20_000);

test("categories: a drop-down of the instance's list, in its order, and a box with suggestions without one", async () => {
  const page = await browser.newPage();
  try {
    // Without a list: a box that suggests the ones in use
    await signIn(page, server.adminToken);
    await page.goto(`${server.url}/#/w/alpha?tab=settings`);
    await page.locator("#s-cat").waitFor();
    expect(await page.locator("#s-cat").evaluate((e) => e.tagName)).toBe("INPUT");
    expect(await page.locator("#s-cat-list option").evaluateAll((o) => o.map((x) => x.getAttribute("value")))).toEqual(["Clients", "Internal", "Projects"]);

    // With a list: the home follows its order, and the forms offer only it
    await server.call(server.adminToken, "PUT", "/v1/admin/settings/workspaces.categories", { value: ["Internal", "Clients", "Projects"] });
    await server.call(server.adminToken, "PATCH", "/v1/workspaces/gamma", { category: "Clients" });
    await server.ctx.db.query("UPDATE workspaces SET category = 'Legacy' WHERE slug = 'beta'").run();
    await page.goto(`${server.url}/#/`);
    await page.reload();
    await page.locator(".cat-group").first().waitFor();
    expect(await page.locator(".cat-group .group-title").evaluateAll((e) => e.map((x) => x.firstChild?.textContent))).toEqual(["Clients", "Projects", "Legacy", "Other"]);

    await page.goto(`${server.url}/#/?new=1`);
    const created = page.locator("#new-cat");
    await created.waitFor();
    expect(await created.evaluate((e) => e.tagName)).toBe("SELECT");
    // The list's first to start with, as the mockup, and none at the end
    expect(await created.locator("option").allTextContents()).toEqual(["Internal", "Clients", "Projects", "No category"]);
    expect(await created.inputValue()).toBe("Internal");
    await created.selectOption("Projects");
    expect(await page.locator(".new-ws .cli-line").textContent()).toContain('--category "Projects"');
    await created.selectOption("");
    expect(await page.locator(".new-ws .cli-line").textContent()).not.toContain("--category");

    // A category from before the list stays one more choice, so saving the name keeps it
    await page.goto(`${server.url}/#/w/beta?tab=settings`);
    const cat = page.locator("#s-cat");
    await cat.waitFor();
    expect(await cat.locator("option").allTextContents()).toEqual(["Legacy (not in the list)", "Internal", "Clients", "Projects", "No category"]);
    expect(await cat.inputValue()).toBe("Legacy");
    await page.locator("#s-name").fill("Beta renamed");
    await page.getByRole("button", { name: "Save" }).first().click();
    await page.locator(".notice.ok", { hasText: "Updated beta." }).waitFor();
    expect((await server.call(server.adminToken, "GET", "/v1/workspaces/beta")).data).toMatchObject({ name: "Beta renamed", category: "Legacy" });
    // And back to none
    await page.locator("#s-cat").selectOption("");
    await page.getByRole("button", { name: "Save" }).first().click();
    await page.locator(".notice.ok", { hasText: "Updated beta." }).waitFor();
    expect((await server.call(server.adminToken, "GET", "/v1/workspaces/beta")).data.category).toBe("");
  } finally {
    await page.close();
    await server.call(server.adminToken, "DELETE", "/v1/admin/settings/workspaces.categories");
  }
}, 20_000);
