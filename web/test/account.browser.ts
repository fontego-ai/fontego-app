// Your account and a person's account in a real browser (headless Chromium): your name, where you are signed in and
// signing one of them out; and a server admin changing someone's name and email in place, on their page. Nothing asks
// in a dialog.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number };
let bo: { token: string; id: number };

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  ana = server.person("ana@example.org", "Ana Ruiz");
  bo = server.person("bo@example.org", "Bo Lind");
});

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

async function open(token: string): Promise<Page> {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on("dialog", (d) => {
    throw new Error(`a dialog opened: ${d.message()}`);
  });
  const code = await server.call(token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { level: 1, name: "Workspaces", exact: true }).waitFor();
  return page;
}

/** Another browser of someone's, signed in with their token */
async function elsewhere(token: string, userAgent: string) {
  const res = await fetch(`${server.url}/v1/session`, { method: "POST", headers: { "content-type": "application/json", "user-agent": userAgent }, body: JSON.stringify({ token }) });
  expect(res.status).toBe(200);
  return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

test("Your account: your name, saved in place; the email, for a server admin to change", async () => {
  const page = await open(ana.token);
  try {
    await page.getByRole("link", { name: "Your account" }).click();
    await page.getByRole("heading", { level: 1, name: "Your account" }).waitFor();
    await expect(page.locator("#acc-email").isDisabled()).resolves.toBe(true);
    await page.getByText("A server admin can change it.").waitFor();
    await page.getByText("fontego account set --name NAME").waitFor();

    // Empty: the form says so, and nothing is sent
    await page.locator("#acc-name").fill("   ");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.locator("#acc-name").evaluate((i) => (i as unknown as { validationMessage: string }).validationMessage)).resolves.toContain("can’t be empty");
    expect(server.ctx.users.byId(ana.id)!.name).toBe("Ana Ruiz");

    await page.locator("#acc-name").fill("Ana María Ruiz");
    await page.getByRole("button", { name: "Save" }).click();
    await page.locator(".notice.ok").getByText("Saved.").waitFor();
    expect(server.ctx.users.byId(ana.id)!.name).toBe("Ana María Ruiz");
    await expect(page.locator(".sidebar .who strong").innerText()).resolves.toBe("Ana María Ruiz");
    await expect(page.locator("#acc-name").inputValue()).resolves.toBe("Ana María Ruiz");
  } finally {
    await page.close();
  }
}, 20_000);

test("Where you are signed in, for everyone: this browser marked, and any other signed out from here", async () => {
  const other = await elsewhere(ana.token, "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Firefox/140.0");
  await elsewhere(bo.token, "Mozilla/5.0 (Windows NT 10.0) Edg/140.0");
  const page = await open(ana.token);
  try {
    await page.goto(`${server.url}/#/account`);
    const sessions = page.locator("section", { has: page.getByRole("heading", { name: "Where you are signed in" }) }).locator("tbody tr");
    await sessions.first().waitFor();
    // Only hers, each open one: this browser, the earlier test's and the Firefox; Bo's Edge isn't there
    const open = (await server.call(ana.token, "GET", "/v1/me/sessions")).data.sessions.length as number;
    expect(open).toBe(3);
    await expect(sessions.count()).resolves.toBe(open);
    await expect(page.locator("main").innerText()).resolves.not.toContain("Edge");
    await expect(sessions.filter({ hasText: "(this browser)" }).getByRole("button").count()).resolves.toBe(0);
    const firefox = sessions.filter({ hasText: "Firefox on macOS" });
    await firefox.getByRole("button", { name: "Sign out" }).click();
    await page.getByText("Closed the session of ana@example.org on Firefox on macOS.").waitFor();
    await expect(sessions.count()).resolves.toBe(open - 1);
    expect((await fetch(`${server.url}/v1/me`, { headers: { cookie: other } })).status).toBe(401);
    await page.getByText("fontego account sessions close ID").waitFor();
  } finally {
    await page.close();
  }
}, 20_000);

test("a server admin changes someone's name and email on their page; links to the old address stop working", async () => {
  const page = await open(server.adminToken);
  try {
    await page.goto(`${server.url}/#/people/${bo.id}`);
    await page.getByRole("heading", { level: 1, name: "Bo Lind" }).waitFor();
    await page.getByText(`fontego admin users edit bo@example.org --name NAME --email EMAIL`).waitFor();
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("Nothing changed.").waitFor();

    await page.locator("#edit-name").fill("Bo Lindqvist");
    await page.locator("#edit-email").fill("bo@new.example.org");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("They sign in with bo@new.example.org now, not bo@example.org").waitFor();
    // No SMTP here: the notices wait for the admin
    await page.getByText("Not every notice went out (no SMTP is configured)").waitFor();
    await page.getByRole("heading", { level: 1, name: "Bo Lindqvist" }).waitFor();
    await expect(page.locator(".person-head").innerText()).resolves.toContain("bo@new.example.org");
    // Still the same person, at the same address of the web app
    expect(new URL(page.url()).hash).toBe(`#/people/${bo.id}`);
    expect((await server.call(bo.token, "GET", "/v1/me")).data.user.email).toBe("bo@new.example.org");

    // An address that has an account already: the notice says why, and nothing changes
    await page.locator("#edit-email").fill("ana@example.org");
    await page.getByRole("button", { name: "Save" }).click();
    await page.locator(".notice.fail").getByText("ana@example.org already has an account here.").waitFor();
    expect(server.ctx.users.byId(bo.id)!.email).toBe("bo@new.example.org");

    // Someone invited without a name: their email can be fixed alone
    const nameless = (await server.call(server.adminToken, "POST", "/v1/admin/users/invitations", { email: "nameles@example.org" })).data.user.id;
    await page.goto(`${server.url}/#/people/${nameless}`);
    await page.getByRole("heading", { level: 1, name: "nameles@example.org" }).waitFor();
    await page.locator("#edit-email").fill("nameless@example.org");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("They sign in with nameless@example.org now").waitFor();
    // Their invitation went again, to the new address: its link is right there to pass on
    await page.getByText("Pass this link to nameless@example.org yourself").waitFor();
    expect(server.ctx.users.byId(nameless)!.name).toBe("");

    // Their own account: the sidebar follows
    await page.goto(`${server.url}/#/people/${server.ctx.users.byEmail("admin@example.org")!.id}`);
    await page.locator(".crumbs", { hasText: "Admin" }).waitFor();
    await page.locator("#edit-name").fill("Admin Prime");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("Saved: Admin Prime.").waitFor();
    await expect(page.locator(".sidebar .who strong").innerText()).resolves.toBe("Admin Prime");
  } finally {
    await page.close();
  }
}, 20_000);
