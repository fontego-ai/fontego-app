// Activity and the files of each change in a real browser (headless Chromium): the Activity page asks the API once
// per page, never once per workspace, its filters go to the API and "Show older changes" adds the next page, as it
// does in a file's history; each change lists its files with the Rejected path mark; the grid, a folder's list and a
// file say when each last changed; a person's recent changes follow their account, not their email.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number };
let bo: { token: string; id: number };

/** One change set as the CLI sends it, each edit naming the version it starts from */
async function write(token: string, ws: string, files: Record<string, string>, message: string, agent?: string) {
  const ops = [];
  for (const [path, content] of Object.entries(files)) {
    const meta = await server.call(token, "GET", `/v1/workspaces/${ws}/files/${path}?meta=1`);
    ops.push({ op: "put", path, content, baseHash: meta.status === 200 ? meta.data.hash : null });
  }
  const res = await fetch(`${server.url}/v1/workspaces/${ws}/changes`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(agent ? { "fontego-agent": agent } : {}) },
    body: JSON.stringify({ baseCommit: null, message, client: "fontego", ops }),
  });
  expect(res.status).toBe(201);
}

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  ana = server.person("ana@example.org", "Ana Ruiz");
  bo = server.person("bo@example.org", "Bo Lind");
  for (const [slug, name] of [["bakery", "Bakery"], ["notes", "Notes"]]) expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug, name })).status).toBe(201);
  expect((await server.call(server.adminToken, "PUT", "/v1/workspaces/bakery/members/ana@example.org", { role: "editor" })).status).toBe(200);
  expect((await server.call(server.adminToken, "PUT", "/v1/workspaces/notes/members/bo@example.org", { role: "editor" })).status).toBe(200);
  await write(server.adminToken, "bakery", { "README.md": "# Bakery\n", "clients/harbor/context.md": "Harbor\n", "clients/green/context.md": "Green\n", "knowledge/prices.md": "Prices\n", "knowledge/products.md": "Products\n" }, "Start the bakery");
  await write(ana.token, "bakery", { "clients/harbor/context.md": "Harbor, gluten-free\n" }, "Gluten-free is still an open question");
  await write(ana.token, "bakery", { "hooks/run.json": "{}\n" }, "Let agents sync after each edit", "claude-code");
  expect((await server.call(server.adminToken, "PUT", "/v1/workspaces/bakery/paths/rejected/hooks/**")).status).toBe(200);
  for (let i = 1; i <= 32; i++) await write(bo.token, "notes", { [`day-${i}.md`]: `${i}\n` }, `Note of day ${i}`);
});

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

async function signIn(page: Page, token = server.adminToken) {
  page.setDefaultTimeout(5000);
  const code = await server.call(token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { level: 1, name: "Workspaces", exact: true }).waitFor();
}

const changes = (page: Page) => page.locator(".history .commits > li");
/** The page as the browser sees it, without the DOM's types here (the web's strict CSP allows no string to evaluate) */
type Doc = { document: { querySelectorAll(s: string): { length: number }; querySelector(s: string): { textContent: string | null } | null } };
/** Waits until the page shows exactly this many of what the selector finds */
const shows = (page: Page, selector: string, n: number) =>
  page.waitForFunction(([sel, n]) => (globalThis as unknown as Doc).document.querySelectorAll(sel).length === n, [selector, n] as const);
const count = (page: Page, n: number) => shows(page, ".history .commits > li", n);

test("Activity: one call per page, filters through the API, older pages added below, each change with its files", async () => {
  const page = await browser.newPage();
  const asked: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/v1/")) asked.push(path);
  });
  try {
    await signIn(page);
    asked.length = 0;
    await page.getByRole("link", { name: "Activity", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "Activity" }).waitFor();
    await count(page, 30);
    // Never a call per workspace
    expect(asked.filter((p) => p.includes("/history"))).toEqual([]);
    expect(asked.filter((p) => p === "/v1/activity")).toHaveLength(1);
    await expect(page.locator(".cli-line").first().innerText()).resolves.toBe("In the terminal: fontego activity --files");

    await page.getByRole("button", { name: "Show older changes" }).click();
    await count(page, 35);
    await expect(page.getByRole("button", { name: "Show older changes" }).count()).resolves.toBe(0);
    await expect(changes(page).last().innerText()).resolves.toContain("Start the bakery");

    // The first change of the bakery: three files shown, the rest on asking
    const start = changes(page).filter({ hasText: "Start the bakery" });
    await expect(start.locator(".commit-files li").count()).resolves.toBe(4);
    await start.getByRole("button", { name: "+ 2 more files" }).click();
    await expect(start.locator(".commit-files a").allInnerTexts()).resolves.toEqual(["README.md", "clients/green/context.md", "clients/harbor/context.md", "knowledge/prices.md", "knowledge/products.md"]);
    await expect(start.locator(".commit-meta").innerText()).resolves.toContain("in Bakery");

    await page.locator("#f-kind").selectOption("agents");
    await count(page, 1);
    const hook = changes(page).first();
    await expect(hook.locator(".badge.rejected").innerText()).resolves.toBe("Rejected path");
    await expect(hook.locator(".badge.rejected").getAttribute("title")).resolves.toContain("not synced");
    await expect(hook.locator(".agent-mark").innerText()).resolves.toBe("Ana's agent");
    await expect(hook.locator(".commit-meta").innerText()).resolves.toContain("(claude-code)");
    await expect(page.locator(".cli-line").first().innerText()).resolves.toBe("In the terminal: fontego activity --agents --files");

    await page.locator("#f-kind").selectOption("all");
    await page.locator("#f-who").selectOption(String(ana.id));
    await count(page, 2);
    await expect(page.locator(".cli-line").first().innerText()).resolves.toBe("In the terminal: fontego activity --person ana@example.org --files");
  } finally {
    await page.close();
  }
}, 30_000);

test("someone who isn't in a workspace never sees its changes", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page, ana.token);
    await page.getByRole("link", { name: "Activity", exact: true }).click();
    await count(page, 3);
    await expect(page.locator(".history").innerText()).resolves.not.toContain("Note of day");
  } finally {
    await page.close();
  }
}, 20_000);

test("the grid, a folder's list and a file say when each one last changed, and what changed", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/w/bakery`);
    // The last change was an agent's: the header says so, as the activity does
    await expect(page.locator(".ws-meta [data-updated]").innerText()).resolves.toBe("Updated just now by Ana's agent");
    const clients = page.locator(".tile-card", { hasText: "clients" });
    await clients.locator(".tile-meta time").waitFor();
    await expect(clients.locator(".tile-meta").innerText()).resolves.toMatch(/^2 files · just now/);
    await expect(clients.locator(".tile-meta").getAttribute("title")).resolves.toBe("Gluten-free is still an open question");
    await expect(page.locator(".tile-card", { hasText: "knowledge" }).locator(".tile-meta").getAttribute("title")).resolves.toBe("Start the bakery");

    await page.getByRole("button", { name: "Tree" }).click();
    await page.goto(`${server.url}/#/w/bakery/f/clients`);
    const harbor = page.locator(".folder-list li", { hasText: "harbor" }).locator(".when");
    await page.waitForFunction(() => !!(globalThis as unknown as Doc).document.querySelector(".folder-list .when")?.textContent);
    await expect(harbor.innerText()).resolves.toBe("Gluten-free is still an open question · just now");
    await expect(page.locator(".file-head .size").innerText()).resolves.toBe("2 files · last change just now by Ana Ruiz");

    await page.goto(`${server.url}/#/w/bakery/f/clients/harbor/context.md`);
    await expect(page.locator(".file-note").first().innerText()).resolves.toContain("Last change: Gluten-free is still an open question · Ana Ruiz");
    await page.getByRole("button", { name: "Grid" }).click();
  } finally {
    await page.close();
  }
}, 20_000);

test("a workspace's Activity tab lists its changes with their files; a file's history only its own", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page, ana.token);
    await page.goto(`${server.url}/#/w/bakery?tab=activity`);
    await shows(page, ".ws-panel .commits > li", 3);
    // A file still there opens in the workspace; the rejected one is marked
    const start = page.locator(".ws-panel .commits > li", { hasText: "Start the bakery" });
    await start.getByRole("link", { name: "README.md" }).click();
    await page.waitForURL(/README\.md/);
    await page.goto(`${server.url}/#/w/bakery/f/clients/harbor/context.md?tab=activity&only=1`);
    await shows(page, ".ws-panel .commits > li", 2);
    await expect(page.locator(".ws-panel .cli-line").innerText()).resolves.toBe("In the terminal: fontego log bakery clients/harbor/context.md --files");
  } finally {
    await page.close();
  }
}, 20_000);

test("a person's recent changes follow their account when their email changes", async () => {
  const page = await browser.newPage();
  try {
    expect((await server.call(server.adminToken, "PATCH", `/v1/admin/users/${ana.id}`, { email: "ana.ruiz@example.org" })).status).toBe(200);
    await signIn(page);
    await page.goto(`${server.url}/#/people/${ana.id}`);
    const recent = page.locator(".admin-section", { hasText: "Recent changes" });
    await recent.waitFor();
    await expect(recent.locator(".commits > li").count()).resolves.toBe(2);
    await expect(recent.innerText()).resolves.toContain("in Bakery");
    // A change of theirs while the page is open comes in on top, marked New
    await write(ana.token, "bakery", { "knowledge/prices.md": "Prices, December\n" }, "December prices");
    const fresh = recent.locator(".commits > li.fresh", { hasText: "December prices" });
    await fresh.waitFor({ timeout: 10_000 });
    await expect(fresh.locator(".badge.new").innerText()).resolves.toBe("New");
    await expect(recent.locator(".commits > li").count()).resolves.toBe(3);
  } finally {
    await page.close();
  }
}, 20_000);

test("each file of a change says whether it came in, changed or went, as the CLI's A, M and D do", async () => {
  const page = await browser.newPage();
  try {
    const meta = await server.call(bo.token, "GET", "/v1/workspaces/notes/files/day-1.md?meta=1");
    const gone = await server.call(bo.token, "POST", "/v1/workspaces/notes/changes", {
      baseCommit: null,
      message: "Day 1 goes, day 2 changes, day 33 comes",
      ops: [
        { op: "delete", path: "day-1.md", baseHash: meta.data.hash },
        { op: "put", path: "day-2.md", content: "2, again\n", baseHash: (await server.call(bo.token, "GET", "/v1/workspaces/notes/files/day-2.md?meta=1")).data.hash },
        { op: "put", path: "day-33.md", content: "33\n", baseHash: null },
      ],
    });
    expect(gone.status).toBe(201);
    await signIn(page, bo.token);
    await page.goto(`${server.url}/#/w/notes?tab=activity`);
    const row = page.locator(".ws-panel .commits > li", { hasText: "Day 1 goes" });
    await row.waitFor();
    const marks = await row.locator(".commit-files li").evaluateAll((lis) =>
      lis.map((li) => {
        const op = (li as unknown as { querySelector(s: string): { textContent: string; getAttribute(a: string): string } }).querySelector(".op");
        return [op.textContent, op.getAttribute("aria-label"), op.getAttribute("title"), (li as unknown as { textContent: string }).textContent.slice(1)];
      }),
    );
    expect(marks).toEqual([
      ["−", "deleted", "deleted", "day-1.md"],
      ["•", "changed", "changed", "day-2.md"],
      ["+", "added", "added", "day-33.md"],
    ]);
  } finally {
    await page.close();
  }
}, 20_000);

test("a file's history comes a page at a time: Show older changes asks for the next one with its cursor", async () => {
  expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug: "diary", name: "Diary" })).status).toBe(201);
  expect((await server.call(server.adminToken, "PUT", "/v1/workspaces/diary/members/bo@example.org", { role: "editor" })).status).toBe(200);
  for (let i = 1; i <= 32; i++) await write(bo.token, "diary", { "log.md": `${i}\n` }, `Entry ${i}`);
  await write(bo.token, "diary", { "other.md": "x\n" }, "Something else");
  const page = await browser.newPage();
  const asked: URL[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname.endsWith("/history")) asked.push(url);
  });
  try {
    await signIn(page, bo.token);
    await page.goto(`${server.url}/#/w/diary/f/log.md?tab=activity&only=1`);
    await shows(page, ".ws-panel .commits > li", 30);
    await expect(page.locator(".ws-panel .commits > li").first().innerText()).resolves.toContain("Entry 32");
    await expect(page.locator(".ws-panel .cli-line").innerText()).resolves.toBe("In the terminal: fontego log diary log.md --files");
    const first = asked.find((u) => u.searchParams.get("path") === "log.md")!;
    expect(first.searchParams.get("cursor")).toBeNull();
    // A change made meanwhile doesn't push the next page: it comes on top, the older ones follow where they were
    await write(bo.token, "diary", { "log.md": "33\n" }, "Entry 33");
    await page.getByRole("button", { name: "Show older changes" }).click();
    await shows(page, ".ws-panel .commits > li", 33);
    await expect(page.locator(".ws-panel .commits > li").last().innerText()).resolves.toContain("Entry 1");
    await expect(page.getByRole("button", { name: "Show older changes" }).count()).resolves.toBe(0);
    const subjects = await page.locator(".ws-panel .commits > li .commit-msg").allInnerTexts();
    expect(new Set(subjects).size).toBe(subjects.length);
    expect(asked.filter((u) => u.searchParams.get("path") === "log.md" && u.searchParams.get("cursor"))).toHaveLength(1);
  } finally {
    await page.close();
  }
}, 30_000);
