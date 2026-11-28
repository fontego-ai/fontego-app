// Flows of the web app in a real browser (headless Chromium): signing out when the network fails, the skip link and
// the file tree with the keyboard, and saving settings when one of them is refused.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  const created = await server.call(server.adminToken, "POST", "/v1/workspaces", { slug: "alpha", name: "ALPHA" });
  expect(created.status).toBe(201);
  const written = await server.call(server.adminToken, "POST", "/v1/workspaces/alpha/changes", {
    baseCommit: null,
    ops: [{ op: "put", path: "alpha.md", content: "# Inside alpha", baseHash: null }],
  });
  expect(written.status).toBe(201);
});

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

async function signIn(page: Page) {
  page.setDefaultTimeout(5000);
  const code = await server.call(server.adminToken, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
}

test("signing out with the network down says so, and keeps the session until it really ends", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    const cut = (route: import("playwright").Route) => (route.request().method() === "DELETE" ? route.abort("internetdisconnected") : route.fallback());
    await page.route("**/v1/session", cut);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("alert").textContent()).resolves.toContain("Couldn't sign out");
    expect(new URL(page.url()).hash).not.toBe("#/login");
    await page.unroute("**/v1/session", cut);
    await page.getByRole("button", { name: "Sign out" }).click(); // the button is back: try again
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    // Signed out for real: a private page asks to sign in again.
    await page.goto(`${server.url}/#/w/alpha`);
    await page.reload();
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  } finally {
    await page.close();
  }
}, 20_000);

for (const at of ["#/w/alpha", "#/w/alpha/f/alpha.md"]) {
  test(`"Skip to content" from ${at} keeps the page and puts the focus on it`, async () => {
    const page = await browser.newPage();
    try {
      await signIn(page);
      await page.goto(server.url + "/" + at);
      await page.locator(".ws-left").waitFor();
      // The first stop of the keyboard on the page, shown once it has the focus.
      await page.locator("a.skip").focus();
      await page.keyboard.press("Enter");
      expect(new URL(page.url()).hash).toBe(at);
      expect(String(await page.evaluate("document.activeElement && document.activeElement.id"))).toBe("main");
      await page.locator(".ws-left").waitFor(); // still the same screen
    } finally {
      await page.close();
    }
  }, 20_000);
}

test("a file can be picked and opened with the keyboard", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/w/alpha`);
    await page.getByRole("button", { name: "Tree", exact: true }).click(); // the files as a tree
    await page.locator(".tree-pane").waitFor();
    // "/" goes to the filter, a name narrows the tree, and the arrow goes down into it.
    await page.keyboard.press("/");
    expect(String(await page.evaluate("document.activeElement && document.activeElement.id"))).toBe("files-filter");
    await page.keyboard.type("alpha");
    await page.keyboard.press("ArrowDown");
    expect(String(await page.evaluate("document.activeElement && document.activeElement.dataset.path"))).toBe("alpha.md");
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "Inside alpha" }).waitFor();
    expect(new URL(page.url()).hash).toBe("#/w/alpha/f/alpha.md");
  } finally {
    await page.close();
  }
}, 20_000);

test("settings with one refused: each field says what happened, what was typed stays, and only the rest goes again", async () => {
  const page = await browser.newPage();
  const puts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "PUT" && r.url().includes("/v1/admin/settings/")) puts.push(decodeURIComponent(r.url().split("/v1/admin/settings/")[1]!));
  });
  // What is in effect, read the way `fontego admin settings` reads it: through the CLI.
  const effective = async () => {
    const cli = Bun.spawn(["bun", join(import.meta.dir, "../../../fontego-cli/cli/src/main.ts"), "admin", "settings", "--json"], {
      env: { ...process.env, FONTEGO_URL: server.url, FONTEGO_TOKEN: server.adminToken, XDG_CACHE_HOME: join(server.dir, "cli-cache"), XDG_CONFIG_HOME: join(server.dir, "cli-config"), FONTEGO_CREDENTIAL_STORE: "file" },
      stdout: "pipe",
      stderr: "inherit",
    });
    const out = JSON.parse(await new Response(cli.stdout).text()) as { settings: Array<{ key: string; value: unknown }> };
    await cli.exited;
    return Object.fromEntries(out.settings.map((s) => [s.key, s.value]));
  };
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/admin/settings`);
    await page.locator("#setting-smtp-host").fill("smtp.example.org");
    await page.locator("#setting-smtp-user").fill("mailer");
    await page.locator("#setting-smtp-from").fill("not an address");
    const mail = page.locator("form.settings-form:has(#setting-smtp-host)");
    await mail.getByRole("button", { name: "Save", exact: true }).click();
    const status = (key: string) => page.locator(`.setting:has(#setting-${key}) .setting-status`);
    await status("smtp-from").filter({ hasText: "Not saved" }).waitFor();
    expect(await status("smtp-host").textContent()).toBe("Saved.");
    expect(await status("smtp-user").textContent()).toBe("Saved.");
    expect(await mail.locator(".setting-save .notice").textContent()).toContain("Not saved: smtp.from");
    expect(await page.locator("#setting-smtp-from").inputValue()).toBe("not an address"); // what was typed stays
    let now = await effective();
    expect([now["smtp.host"], now["smtp.user"], now["smtp.from"]]).toEqual(["smtp.example.org", "mailer", null]);
    // Corrected and saved again: only the one that was missing goes.
    puts.length = 0;
    await page.locator("#setting-smtp-from").fill("Ops <ops@example.org>");
    await mail.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Saved smtp.from." }).waitFor();
    expect(puts).toEqual(["smtp.from"]);
    now = await effective();
    expect([now["smtp.host"], now["smtp.user"], now["smtp.from"]]).toEqual(["smtp.example.org", "mailer", "Ops <ops@example.org>"]);
  } finally {
    await page.close();
  }
}, 30_000);

test("a badly encoded link in a README doesn't break the workspace's page (2026-11-28)", async () => {
  const written = await server.call(server.adminToken, "POST", "/v1/workspaces/alpha/changes", {
    baseCommit: null,
    ops: [{ op: "put", path: "README.md", content: "Hello [one](%zz) and [two](#/w/%zz)\n", baseHash: null }],
  });
  expect(written.status).toBe(201);
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/w/alpha`);
    await page.getByRole("link", { name: "one" }).waitFor();
    expect(await page.getByText("Something went wrong").count()).toBe(0);
    await page.goto(`${server.url}/#/w/%zz`);
    await page.getByText("Not found").first().waitFor();
  } finally {
    await page.close();
  }
}, 20_000);
