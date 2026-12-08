// In a real browser: each workspace's icon (on its card, the pinned ones, its header and Jump to, and nothing where it
// has none), its tags (on the card and in About), the home filtered by tags, changing both in Settings, a new
// workspace with its own or from a template, a change by someone else showing up by itself, and a tag renamed or
// taken away from every workspace in Admin.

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
  const ws: Array<[string, string, Record<string, unknown>]> = [
    ["alpha", "Projects", { icon: "rocket", tags: ["launch", "q4-planning", "shops"] }],
    ["beta", "Clients", { icon: "briefcase", tags: ["clients", "q4-planning", "legal", "grocery", "supply", "eu"] }],
    ["gamma", "Clients", { tags: ["clients"] }],
    ["hidden", "Clients", { icon: "lock", tags: ["merger"] }],
  ];
  for (const [slug, category, extra] of ws) {
    expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug, name: slug.toUpperCase(), category, ...extra })).status).toBe(201);
    if (slug !== "hidden") await server.call(server.adminToken, "PUT", `/v1/workspaces/${slug}/members/ana@example.org`, { role: slug === "alpha" ? "admin" : "reader" });
  }
  await server.call(ana.token, "PUT", "/v1/me/preferences/pinned/alpha");
  await server.call(ana.token, "PUT", "/v1/me/preferences/pinned/gamma");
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

/** Waits until the cards are these (the page draws after the address changes), or fails with what they were last */
async function cardsAre(page: Page, want: string[], ms = 3000) {
  const end = Date.now() + ms;
  let last = (await cardNames(page)).sort();
  while (!Bun.deepEquals(last, [...want].sort()) && Date.now() < end) {
    await Bun.sleep(40);
    last = (await cardNames(page)).sort();
  }
  expect(last).toEqual([...want].sort());
}
const card = (page: Page, name: string) => page.locator("a.card", { has: page.locator("h2", { hasText: name }) });
const cardNames = (page: Page) => page.locator("a.card h2").allTextContents();
/** Which drawing an icon is: the path of core's name, as the web draws it */
const iconPath = async (name: string) => (await import("../src/workspace-icons.ts")).WORKSPACE_ICON_PATHS[name as "rocket"];
const pathOf = (page: Page, selector: string) => page.locator(`${selector} path`).getAttribute("d");

test("the icon on the card, the pinned ones, the header and Jump to; with none, nothing in its place", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    expect(await card(page, "ALPHA").locator("h2 svg.ws-icon path").getAttribute("d")).toBe(await iconPath("rocket"));
    expect(await card(page, "BETA").locator("h2 svg.ws-icon path").getAttribute("d")).toBe(await iconPath("briefcase"));
    expect(await card(page, "GAMMA").locator("h2 svg").count()).toBe(0);
    // Pinned: alpha with its icon, gamma with nothing before its name
    const pins = page.locator(".nav-group a.nav-item");
    expect(await pins.nth(0).locator("svg.ws-icon path").getAttribute("d")).toBe(await iconPath("rocket"));
    expect(await pins.nth(1).locator("svg").count()).toBe(0);
    // Nobody hears of a workspace she isn't in, nor of its tags
    expect(await cardNames(page)).not.toContain("HIDDEN");
    expect(await page.locator(".tag-filter").textContent()).not.toContain("merger");

    await card(page, "ALPHA").click();
    await page.locator(".ws-title h1", { hasText: "ALPHA" }).waitFor();
    expect(await pathOf(page, ".ws-title svg.head-icon")).toBe(await iconPath("rocket"));

    await page.keyboard.press("Control+k");
    await page.locator("#pal-q").fill("beta");
    const row = page.locator(".pal-item", { hasText: "BETA" });
    expect(await row.locator("svg.ws-icon path").getAttribute("d")).toBe(await iconPath("briefcase"));
    // A tag finds its workspaces too
    await page.locator("#pal-q").fill("legal");
    expect(await page.locator(".pal-item .lbl").allTextContents()).toEqual(["BETA"]);
    await page.keyboard.press("Escape");
  } finally {
    await page.close();
  }
});

test("tags on the card (four and +N) and in About, each the home filtered by it; marked ones keep those with all", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    expect(await card(page, "BETA").locator(".card-tags .tag").allTextContents()).toEqual(["clients", "q4-planning", "legal", "grocery", "+2"]);
    expect(await card(page, "BETA").locator(".tag.more").getAttribute("title")).toBe("supply, eu");

    // The row of tags, the most used first, each with how many of hers have it
    const chip = (t: string) => page.locator(".tag-filter button.tag-chip", { hasText: new RegExp(`^${t}\\d`) });
    expect((await page.locator(".tag-filter button.tag-chip").allTextContents()).slice(0, 2)).toEqual(["clients2", "q4-planning2"]);
    await chip("q4-planning").click();
    await page.waitForURL(/#\/\?tag=q4-planning$/);
    await cardsAre(page, ["ALPHA", "BETA"]);
    await chip("clients").click();
    await page.waitForURL(/tag=q4-planning,clients$/);
    await cardsAre(page, ["BETA"]);
    // A category keeps the marked tags its workspaces have
    await page.locator(".cat-filter button", { hasText: /^Projects/ }).click();
    await page.waitForURL(/#\/c\/Projects\?tag=q4-planning$/);
    await cardsAre(page, ["ALPHA"]);
    await page.locator(".tag-filter button", { hasText: "Clear" }).click();
    await page.waitForURL(/#\/c\/Projects$/);

    // The text filter finds a tag
    await page.goto(`${server.url}/#/`);
    await cardsAre(page, ["ALPHA", "BETA", "GAMMA"]);
    await page.locator("#home-filter").fill("grocery");
    await cardsAre(page, ["BETA"]);
    await page.locator("#home-filter").fill("");

    // About: each tag a link to the home with it
    await page.goto(`${server.url}/#/w/beta`);
    const about = page.locator(".blk-about");
    await about.locator("a.tag").first().waitFor();
    expect(await about.locator("a.tag").allTextContents()).toEqual(["clients", "q4-planning", "legal", "grocery", "supply", "eu"]);
    await about.locator("a.tag", { hasText: "legal" }).click();
    await page.waitForURL(/#\/\?tag=legal$/);
    await cardsAre(page, ["BETA"]);
    // Typed by hand in the address, a tag is read as it is kept
    await page.goto(`${server.url}/#/?tag=Q4%20Planning`);
    await cardsAre(page, ["ALPHA", "BETA"]);
  } finally {
    await page.close();
  }
});

test("Settings: the icon from its tiles, tags added and taken away, saved in one go, and the command under it", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/w/alpha?tab=settings`);
    const picked = () => page.locator(".icon-pick input:checked").getAttribute("value");
    expect(await picked()).toBe("rocket");
    expect(await page.locator(".icon-chosen").textContent()).toBe("rocket · launches, products, startups");
    await page.locator('.icon-pick input[aria-label="scales"]').check();
    expect(await page.locator(".icon-chosen").textContent()).toBe("scales · legal, contracts, compliance");

    const tags = () => page.locator(".tag-edit .tag").evaluateAll((els) => els.map((e) => e.firstChild!.textContent));
    expect(await tags()).toEqual(["launch", "q4-planning", "shops"]);
    await page.locator('.tag-edit button[aria-label="Remove shops"]').click();
    await page.locator("#s-tags").fill("Legal Team");
    expect(await page.locator("#s-tags-hint").textContent()).toBe("Kept as legal-team. Enter adds it.");
    await page.keyboard.press("Enter");
    await page.locator("#s-tags").fill("a/b");
    expect(await page.locator("#s-tags-hint").textContent()).toBe(`Can’t be a tag: "a/b" can't be a tag: use letters, digits and dashes.`);
    await page.locator("#s-tags").fill("");
    await page.locator("#s-tags").press("Backspace"); // takes legal-team away
    await page.locator("#s-tags").fill("eu,");
    expect(await tags()).toEqual(["launch", "q4-planning", "eu"]);
    // Typed and not added yet: Save adds it
    await page.locator("#s-tags").fill("Retail");
    expect(await page.locator(".cli-line").first().textContent()).toContain('--icon ICON --tags "TAG, TAG"');
    await page.locator(".settings-form button", { hasText: "Save" }).first().click();
    await page.locator(".notice.ok", { hasText: "Updated alpha." }).waitFor();
    const saved = (await server.call(ana.token, "GET", "/v1/workspaces/alpha")).data;
    expect([saved.icon, saved.tags]).toEqual(["scales", ["launch", "q4-planning", "eu", "retail"]]);
    expect(await pathOf(page, ".ws-title svg.head-icon")).toBe(await iconPath("scales"));

    // None takes it away, and the header has nothing in its place
    await page.locator('.icon-pick input[aria-label="No icon"]').check();
    await page.locator(".settings-form button", { hasText: "Save" }).first().click();
    // The page is drawn again with the same notice: its header loses the icon
    await page.locator(".ws-title svg").waitFor({ state: "detached" });
    expect((await server.call(ana.token, "GET", "/v1/workspaces/alpha")).data.icon).toBeNull();
  } finally {
    await page.close();
  }
});

test("saving the name keeps a tag someone else added meanwhile: Settings sends the icon and tags only when changed", async () => {
  const page = await browser.newPage();
  try {
    // No live updates, so the page can't learn of the new tag before saving
    await page.route("**/v1/events", (route) => route.abort());
    await signIn(page);
    await page.goto(`${server.url}/#/w/alpha?tab=settings`);
    await page.locator("#s-desc").waitFor();
    await server.call(server.adminToken, "PUT", "/v1/workspaces/alpha/tags/added-meanwhile");
    await page.locator("#s-desc").fill("Spring range launch");
    await page.locator(".settings-form button", { hasText: "Save" }).first().click();
    await page.locator(".notice.ok", { hasText: "Updated alpha." }).waitFor();
    const now = (await server.call(ana.token, "GET", "/v1/workspaces/alpha")).data;
    expect(now.description).toBe("Spring range launch");
    expect(now.tags).toContain("added-meanwhile");
  } finally {
    await page.close();
  }
});

test("a change someone else makes to the tags shows on her cards by itself", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await card(page, "GAMMA").waitFor();
    expect(await card(page, "GAMMA").locator(".tag").allTextContents()).toEqual(["clients"]);
    await server.call(server.adminToken, "PUT", "/v1/workspaces/gamma/tags/Bakery");
    await card(page, "GAMMA").locator(".tag", { hasText: "bakery" }).waitFor();
    await server.call(server.adminToken, "PATCH", "/v1/workspaces/gamma", { icon: "store" });
    await card(page, "GAMMA").locator("h2 svg.ws-icon").waitFor();
  } finally {
    await page.close();
  }
});

test("a server admin starts a new workspace from a template, which fills in its icon and tags, and sees what else it brings", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page, server.adminToken);
    await page.goto(`${server.url}/#/?new=1`);
    await page.locator("#new-name").fill("Bakery");
    expect(await page.locator(".new-ws .icon-pick input:checked").getAttribute("aria-label")).toBe("No icon");
    await page.locator("#new-tpl").selectOption("demo");
    expect(await page.locator(".new-ws .icon-pick input:checked").getAttribute("aria-label")).toBe("store");
    expect(await newTags(page)).toEqual(["example", "bakery"]);
    expect(await page.locator(".new-ws .template-brings").textContent()).toBe("demo also brings a line for 2 top folders.");
    // What the template brings isn't repeated in the command
    const cli = await page.locator(".new-ws .cli-line").textContent();
    expect(cli).toContain("--template demo");
    expect(cli).not.toContain("--icon");
    expect(cli).not.toContain("--tags");
    await page.locator(".new-ws button", { hasText: "Create" }).click();
    await page.locator(".ws-title h1", { hasText: "Bakery" }).waitFor();
    expect(await pathOf(page, ".ws-title svg.head-icon")).toBe(await iconPath("store"));
    // The template's folder lines, on the folders' tiles
    await page.locator(".tile-card", { hasText: "clients" }).locator(".tile-desc", { hasText: "One folder per client" }).waitFor();
    expect((await server.call(server.adminToken, "GET", "/v1/workspaces/bakery")).data.tags).toEqual(["example", "bakery"]);
  } finally {
    await page.close();
  }
});

test("New workspace takes an icon and tags of its own; what differs from the template's goes, as its command says", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page, server.adminToken);
    await page.goto(`${server.url}/#/?new=1`);
    await page.locator("#new-name").fill("Launch room");
    await page.locator('.new-ws .icon-pick input[aria-label="rocket"]').check();
    expect(await page.locator(".new-ws .icon-chosen").textContent()).toBe("rocket · launches, products, startups");
    await page.locator("#new-tags").fill("Q4 planning,");
    await page.locator("#new-tags").fill("launch");
    await page.keyboard.press("Enter");
    expect(await newTags(page)).toEqual(["q4-planning", "launch"]);
    expect(await page.locator(".new-ws .cli-line").textContent()).toBe(`In the terminal: fontego workspace create launch-room --name "Launch room" --icon rocket --tags "q4-planning, launch"`);
    // Changed here, they stay when a template is chosen, and the command says they win over its
    await page.locator("#new-tpl").selectOption("demo");
    expect(await page.locator(".new-ws .icon-pick input:checked").getAttribute("aria-label")).toBe("rocket");
    expect(await newTags(page)).toEqual(["q4-planning", "launch"]);
    expect(await page.locator(".new-ws .cli-line").textContent()).toContain("--template demo --icon rocket --tags");
    // A tag typed and not added yet goes in on Create
    await page.locator("#new-tags").fill("Spring");
    await page.locator(".new-ws button", { hasText: "Create" }).click();
    await page.locator(".ws-title h1", { hasText: "Launch room" }).waitFor();
    const made = (await server.call(server.adminToken, "GET", "/v1/workspaces/launch-room")).data;
    expect([made.icon, made.tags]).toEqual(["rocket", ["q4-planning", "launch", "spring"]]);

    // Left as the template's, they follow the template chosen, back to none for Empty
    await page.goto(`${server.url}/#/?new=1`);
    await page.locator("#new-tpl").selectOption("demo");
    expect(await newTags(page)).toEqual(["example", "bakery"]);
    await page.locator("#new-tpl").selectOption("");
    expect(await page.locator(".new-ws .icon-pick input:checked").getAttribute("aria-label")).toBe("No icon");
    expect(await newTags(page)).toEqual([]);
    // With the icon of the template taken away, the command says none
    await page.locator("#new-tpl").selectOption("demo");
    await page.locator('.new-ws .icon-pick input[aria-label="No icon"]').check();
    expect(await page.locator(".new-ws .cli-line").textContent()).toContain("--template demo --icon none");
  } finally {
    await page.close();
  }
});

test("Admin, Tags: every tag, archived workspaces too; renamed or taken away in all at once, and her cards follow", async () => {
  await server.call(server.adminToken, "PUT", "/v1/workspaces/hidden/tags/supply");
  const admin = await browser.newPage();
  const page = await browser.newPage();
  try {
    await signIn(admin, server.adminToken);
    await signIn(page);
    await card(page, "BETA").locator(".tag", { hasText: "q4-planning" }).waitFor();
    await admin.goto(`${server.url}/#/admin/tags`);
    const row = (name: string) => admin.locator(".admin-table tbody tr", { has: admin.locator("a.tag", { hasText: new RegExp(`^${name}$`) }) });
    // Read once the row shows: the table comes after the page
    const cells = async (name: string) => {
      await row(name).waitFor();
      return (await row(name).locator("td").allTextContents()).slice(0, 3);
    };
    expect(await cells("supply")).toEqual(["supply", "2", ""]);
    expect(await admin.locator(".cli-line").allTextContents()).toEqual([
      "In the terminal: fontego admin tags rename TAG NEW",
      "In the terminal: fontego admin tags remove TAG",
    ]);
    expect(await row("supply").locator("a.tag").getAttribute("href")).toBe("#/?tag=supply");

    // Renamed: in place, with how it will be kept
    const q4 = (await cells("q4-planning"))[1];
    await row("q4-planning").getByRole("button", { name: "Rename" }).click();
    await admin.locator("#tag-name-q4-planning").fill("Next Quarter");
    await admin.getByRole("button", { name: "Save" }).click();
    await admin.locator(".notice.ok", { hasText: "q4-planning is now next-quarter in " }).waitFor();
    expect((await cells("next-quarter"))[1]).toBe(q4);
    expect(await row("q4-planning").count()).toBe(0);
    // Her cards show it by themselves
    await card(page, "BETA").locator(".tag", { hasText: "next-quarter" }).waitFor();

    // Taken away: one click asks, the second does it
    await row("supply").getByRole("button", { name: "Remove" }).click();
    await row("supply").getByRole("button", { name: "Cancel" }).click();
    await row("supply").getByRole("button", { name: "Remove" }).click();
    await row("supply").getByRole("button", { name: "Remove from 2 workspaces" }).click();
    await admin.locator(".notice.ok", { hasText: "supply taken away from beta, hidden." }).waitFor();
    expect(await row("supply").count()).toBe(0);
    expect((await server.call(server.adminToken, "GET", "/v1/workspaces/hidden")).data.tags).toEqual(["merger"]);
  } finally {
    await admin.close();
    await page.close();
  }
});

/** The tags in the New workspace form, without their × */
const newTags = (page: Page) => page.locator(".new-ws .tag-edit .tag").evaluateAll((els) => els.map((e) => e.firstChild!.textContent));
