// The sign-in page of a server nobody can sign in to yet (headless Chromium): it says why, and where the admin's link
// is, for whoever installed it without a terminal; once someone can, it says nothing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { chromium, type Browser } from "playwright";
import { serveDir, tempDir } from "../../server/test/helpers.ts";

let browser: Browser;
const dir = tempDir("fontego-first-admin-");
const server = serveDir(dir);

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  server.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("no admin, an admin waiting for their link, then nothing", async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  try {
    await page.goto(`${server.url}/#/login`);
    const note = page.locator("#first-admin");
    await note.waitFor();
    expect(await note.textContent()).toContain("This server has no admin yet.");
    expect(await note.textContent()).toContain("FONTEGO_INIT_ADMIN");
    // The form is still there, and keeps the focus
    expect(String(await page.evaluate("document.activeElement && document.activeElement.id"))).toBe("email");

    server.ctx.users.create("ana@example.org", "Ana", true);
    const { link } = server.ctx.accounts.manualLink("ana@example.org");
    await page.reload();
    await note.waitFor();
    expect(await note.textContent()).toContain("Waiting for its first admin.");
    expect(await note.textContent()).toContain("in the server's log");
    // It never names the admin
    expect(await page.locator("body").textContent()).not.toContain("ana@example.org");

    // The link, from the log: the password is chosen, and the page signs in
    await page.goto(`${server.url}/${link.slice(link.indexOf("#"))}`);
    await page.getByLabel("Password", { exact: true }).fill("a good long password");
    await page.getByLabel("The same password again").fill("a good long password");
    await page.getByRole("button", { name: "Save and sign in" }).click();
    await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    await page.waitForLoadState("networkidle");
    expect(await page.locator("#first-admin").count()).toBe(0);
  } finally {
    await page.close();
  }
}, 30_000);
