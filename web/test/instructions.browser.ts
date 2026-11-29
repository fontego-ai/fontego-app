// In a real browser: a workspace's instructions for agents in About (each a link to its file, when it is there) and
// changed in Settings › Instructions for agents, with what is wrong said before anything is sent, and the command.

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
  expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug: "team", name: "Team" })).status).toBe(201);
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/members/ana@example.org", { role: "admin" });
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/files/AGENTS.md", { content: "# How we work\n" });
  await server.call(server.adminToken, "PATCH", "/v1/workspaces/team", { instructions: ["AGENTS.md", "guide/later.md"] });
});

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

async function signIn(page: Page) {
  page.setDefaultTimeout(4000);
  const code = await server.call(ana.token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
}

test("About lists them in order, each a link to its file when it is there", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/w/team`);
    const list = page.locator(".instruction-list");
    await list.waitFor();
    expect(await list.textContent()).toBe("AGENTS.md, guide/later.md");
    expect(await list.locator("a").count()).toBe(1); // guide/later.md isn't there yet
    await list.locator("a", { hasText: "AGENTS.md" }).click();
    await page.getByText("How we work").first().waitFor();
  } finally {
    await page.close();
  }
});

test("Settings changes them: a pattern is refused before anything goes, a list is saved in its order, the command under it", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/w/team?tab=settings`);
    const box = page.locator("#s-instructions");
    expect(await box.inputValue()).toBe("AGENTS.md\nguide/later.md");
    expect(await page.locator(".cli-line", { hasText: "--instructions" }).count()).toBe(1);
    const save = page.locator("form", { has: box }).locator("button", { hasText: "Save" });

    await box.fill("guide/*.md");
    await save.click();
    await page.locator(".notice", { hasText: "names a pattern" }).waitFor();
    expect((await server.call(ana.token, "GET", "/v1/workspaces/team")).data.instructions).toEqual(["AGENTS.md", "guide/later.md"]);

    await box.fill("guide/agents.md\nAGENTS.md");
    await save.click();
    await page.locator(".notice.ok", { hasText: "Updated team." }).waitFor();
    expect((await server.call(ana.token, "GET", "/v1/workspaces/team")).data.instructions).toEqual(["guide/agents.md", "AGENTS.md"]);
  } finally {
    await page.close();
  }
});
