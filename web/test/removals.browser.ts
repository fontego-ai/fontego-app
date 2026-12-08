// In a real browser: Settings › Remove from the history, for server admins only. What it would take is shown before
// anything is done, nothing happens until the workspace's id is typed, then the removal is listed with its undo
// (asked twice), and another tab on the same workspace draws its page again when the history changes.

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
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/files/notes.md", { content: "# Notes\n" });
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/files/private/key.txt", { content: "a key that went in by mistake\n" });
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/files/plan.md", { content: "# Plan\n" });
});

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

async function signIn(page: Page, token: string) {
  page.setDefaultTimeout(5000);
  const code = await server.call(token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
}

test("a workspace's admin who isn't a server admin doesn't see it", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page, ana.token);
    await page.goto(`${server.url}/#/w/team?tab=settings`);
    await page.locator("#s-name").waitFor();
    expect(await page.getByRole("heading", { name: "Remove from the history" }).count()).toBe(0);
  } finally {
    await page.close();
  }
});

test("what it would take first; done only with the id typed; listed, and undone after asking twice", async () => {
  const page = await browser.newPage();
  const other = await browser.newPage();
  try {
    await signIn(page, server.adminToken);
    await signIn(other, server.adminToken);
    // Another tab reads a file of the workspace at the commit it knows
    await other.goto(`${server.url}/#/w/team`);
    await other.getByText("private", { exact: true }).first().waitFor();

    await page.goto(`${server.url}/#/w/team?tab=settings`);
    await page.getByRole("heading", { name: "Remove from the history" }).waitFor();
    await page.locator(".removals", { hasText: "Nothing was ever taken out" }).waitFor();
    await page.locator("#rh-paths").fill("private\nnowhere.md");
    expect(await page.locator(".cli-line", { hasText: "fontego admin history remove team private nowhere.md --check" }).count()).toBe(0); // drawn before typing
    await page.getByRole("button", { name: "See what it would take" }).click();
    const plan = page.locator(".removal-plan");
    await plan.waitFor();
    expect(await plan.textContent()).toContain("Nothing was removed. It would take private/ (1 file(s), 1 version(s)");
    expect(await plan.textContent()).toContain("Not in its history, so nothing of them: nowhere.md");
    expect(await page.locator(".cli-line", { hasText: "fontego admin history remove team private nowhere.md --check" }).count()).toBe(1);

    // The wrong id does nothing
    await page.locator("#rh-confirm").fill("tea");
    await page.getByRole("button", { name: "Take them out of every commit" }).click();
    await page.locator(".notice", { hasText: "That isn't team: nothing changed." }).waitFor();
    expect((await server.call(server.adminToken, "GET", "/v1/admin/workspaces/team/history/removals")).data.removals).toEqual([]);

    // Typing the paths again asks again
    await page.locator("#rh-paths").fill("private");
    expect(await plan.count()).toBe(0);
    await page.getByRole("button", { name: "See what it would take" }).click();
    await page.locator(".removal-plan").waitFor();
    await page.locator("#rh-confirm").fill("team");
    await page.getByRole("button", { name: "Take them out of every commit" }).click();
    await page.locator(".notice.ok", { hasText: "private/ (1 file(s), 1 version(s)" }).waitFor();
    const row = page.locator(".removal", { hasText: "1. Done" });
    await row.waitFor();
    expect(await row.textContent()).toContain("The copy from before stays until");
    expect((await server.call(server.adminToken, "GET", "/v1/workspaces/team/tree?recursive=1")).data.entries.map((e: { path: string }) => e.path)).toEqual(["notes.md", "plan.md"]);

    // The other tab drew its page again: the folder is gone
    await other.getByText("private", { exact: true }).waitFor({ state: "detached" });

    // Undo asks twice
    await row.getByRole("button", { name: "Undo…" }).click();
    await page.locator(".removal", { hasText: "1. Done" }).getByRole("button", { name: "Put them back" }).click();
    await page.locator(".notice.ok", { hasText: "came back" }).waitFor();
    await page.locator(".removal", { hasText: "1. Undone" }).waitFor();
    expect((await server.call(server.adminToken, "GET", "/v1/workspaces/team/tree?recursive=1")).data.entries.map((e: { path: string }) => e.path)).toEqual(["notes.md", "plan.md", "private/key.txt"]);
    await other.getByText("private", { exact: true }).first().waitFor();
  } finally {
    await page.close();
    await other.close();
  }
});
