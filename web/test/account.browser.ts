// Your account and a person's account in a real browser (headless Chromium): your name, where you are signed in and
// signing one of them out; and a server admin changing someone's name and email in place, on their page. Nothing asks
// in a dialog.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { browserSession, startTestServer, type TestServer } from "../../server/test/helpers.ts";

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

/** Another browser of someone's, signed in from their CLI with `fontego open` */
async function elsewhere(credential: string, userAgent: string) {
  const { res, cookie } = await browserSession(server.url, credential, userAgent);
  expect(res.status).toBe(200);
  return cookie;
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
    // Only hers, each open one: this browser, the earlier test's, the Firefox and her CLI; Bo's Edge isn't there
    const open = (await server.call(ana.token, "GET", "/v1/me/sessions")).data.sessions.length as number;
    expect(open).toBe(4);
    await expect(sessions.count()).resolves.toBe(open);
    await expect(page.locator("main").innerText()).resolves.not.toContain("Edge");
    // This browser isn't signed out from the list (the sidebar does that), but it can be renamed like any other
    await expect(sessions.filter({ hasText: "(this browser)" }).getByRole("button").allInnerTexts()).resolves.toEqual(["Rename"]);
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

test("Rename one of your sessions in its row: two machines named alike are told apart; nobody else's", async () => {
  const page = await open(bo.token);
  try {
    await page.goto(`${server.url}/#/account`);
    const sessions = page.locator("section", { has: page.getByRole("heading", { name: "Where you are signed in" }) }).locator("tbody tr");
    await sessions.first().waitFor();
    await page.getByText("fontego account sessions rename ID NAME").waitFor();
    const cli = sessions.filter({ hasText: "CLI" });
    const id = ((await server.call(bo.token, "GET", "/v1/me/sessions")).data.sessions as any[]).find((x) => x.kind === "cli").id as number;
    const before = (await cli.locator("td").nth(2).innerText()).trim();

    // Rename turns the name into a form in its row; Cancel gives the name back as it was
    await cli.getByRole("button", { name: "Rename" }).click();
    const name = page.getByRole("textbox", { name: "Name of this session" });
    await expect(name.inputValue()).resolves.toBe(before);
    await expect(page.locator("input:focus").getAttribute("aria-label")).resolves.toBe("Name of this session");
    await cli.getByRole("button", { name: "Cancel" }).click();
    await expect(cli.locator("td").nth(2).innerText()).resolves.toBe(before);
    await expect(cli.getByRole("button", { name: "Rename" }).isVisible()).resolves.toBe(true);

    // Saved: the notice says it, the row shows it, and so does the API
    await cli.getByRole("button", { name: "Rename" }).click();
    await name.fill("  Agent VPS ");
    await cli.getByRole("button", { name: "Save" }).click();
    await page.getByText(`Session ${id} is now “Agent VPS”.`).waitFor();
    await expect(sessions.filter({ hasText: "CLI" }).locator("td").nth(2).innerText()).resolves.toBe("Agent VPS");
    expect(((await server.call(bo.token, "GET", "/v1/me/sessions")).data.sessions as any[]).find((x) => x.id === id).label).toBe("Agent VPS");

    // An empty name isn't one: the field says so, nothing is sent, and the form stays to fix it
    await sessions.filter({ hasText: "CLI" }).getByRole("button", { name: "Rename" }).click();
    await name.fill("   ");
    await sessions.filter({ hasText: "CLI" }).getByRole("button", { name: "Save" }).click();
    await expect(name.evaluate((i) => (i as unknown as { validationMessage: string }).validationMessage)).resolves.toContain("can’t be empty");
    await expect(name.inputValue()).resolves.toBe("   ");
    expect(((await server.call(bo.token, "GET", "/v1/me/sessions")).data.sessions as any[]).find((x) => x.id === id).label).toBe("Agent VPS");
    await name.fill("Agent VPS 2");
    await sessions.filter({ hasText: "CLI" }).getByRole("button", { name: "Save" }).click();
    await page.getByText(`Session ${id} is now “Agent VPS 2”.`).waitFor();
  } finally {
    await page.close();
  }
}, 20_000);

test("a server admin closes someone's sessions on their page, and never renames them", async () => {
  const page = await open(server.adminToken);
  try {
    await page.goto(`${server.url}/#/people/${bo.id}`);
    const sessions = page.locator("section", { has: page.getByRole("heading", { name: "Signed in on" }) }).locator("tbody tr");
    await sessions.first().waitFor();
    await expect(sessions.getByRole("button", { name: "Close" }).count()).resolves.toBeGreaterThan(0);
    await expect(sessions.getByRole("button", { name: "Rename" }).count()).resolves.toBe(0);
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

test("a fontego open link of someone else asks before it switches whose browser it is (login CSRF, 2026-11-28)", async () => {
  // Another site sends the browser, signed in as Cy, to a link made with Di's own code: it stays Cy's unless they say
  const cy = server.person("cy@example.org", "Cy Park");
  const di = server.person("di@example.org", "Di Moreau");
  const page = await open(cy.token);
  try {
    const whoIs = () => page.evaluate(() => fetch("/v1/me").then((r) => r.json() as Promise<{ user: { email: string } }>).then((m) => m.user.email));
    const codeOf = async () => (await server.call(di.token, "POST", "/v1/session/code")).data.code as string;
    await page.goto(`${server.url}/#/login?code=${await codeOf()}&next=/people`);
    await page.getByRole("heading", { level: 1, name: "Switch account?" }).waitFor();
    await expect(page.locator("p", { hasText: "This link signs this browser in as" }).textContent()).resolves.toBe(
      "This link signs this browser in as Di Moreau (di@example.org). It is signed in as Cy Park (cy@example.org).",
    );
    await expect(whoIs()).resolves.toBe("cy@example.org");
    // The code is out of the address once read
    expect(new URL(page.url()).hash).toBe("#/login");
    await page.getByRole("button", { name: "Stay as cy@example.org" }).click();
    await page.getByRole("heading", { level: 1, name: "People" }).waitFor();
    await expect(whoIs()).resolves.toBe("cy@example.org");

    // Choosing to switch signs the browser in as the code's person
    await page.goto(`${server.url}/#/login?code=${await codeOf()}`);
    await page.getByRole("button", { name: "Sign in as di@example.org" }).click();
    await page.getByRole("heading", { level: 1, name: "Workspaces", exact: true }).waitFor();
    await expect(whoIs()).resolves.toBe("di@example.org");
  } finally {
    await page.close();
  }
}, 20_000);
