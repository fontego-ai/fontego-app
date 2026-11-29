// In a real browser (2026-11-29): Security shows the three lists of paths, and a workspace's admin, who isn't a server
// admin, adds and takes out the paths where both additions stay, with the command for each kind under the form.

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

const union = async () => (await server.call(ana.token, "GET", "/v1/workspaces/team/paths")).data.rules.filter((r: { kind: string }) => r.kind === "union");

test("Security: the union list, added to and taken from by a workspace's admin, with its command", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/w/team?tab=security`);
    const block = page.locator("section", { has: page.getByRole("heading", { name: "Both additions kept" }) });
    await block.waitFor();
    expect(await block.textContent()).toContain("Nothing.");
    // Ana isn't a server admin: she can't add a rejected path, she can add these
    expect(await page.locator("#p-kind option").allTextContents()).toEqual(["Protected", "Both additions kept"]);
    await page.locator("#p-kind").selectOption("union");
    await page.locator(".cli-line", { hasText: "fontego workspace paths union team PATTERN" }).waitFor();

    await page.locator("#p-pattern").fill("notas/**");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.locator(".notice.ok", { hasText: "notas/** is union in team." }).waitFor();
    expect(await union()).toEqual([{ kind: "union", pattern: "notas/**", from: "workspace" }]);
    await block.locator("code", { hasText: "notas/**" }).waitFor();

    await block.getByRole("button", { name: "Remove" }).click();
    await page.locator(".notice.ok", { hasText: "notas/** is no longer union in team." }).waitFor();
    expect(await union()).toEqual([]);
  } finally {
    await page.close();
  }
});
