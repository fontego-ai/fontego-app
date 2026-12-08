// The sidebar's own pages in a real browser (headless Chromium): People and a person's page, Activity with every
// workspace together, and what is left in Admin. A server admin and someone who isn't see different things.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number };
let bo: { token: string; id: number };
let dee: { token: string; id: number };

async function write(token: string, ws: string, path: string, message: string) {
  const r = await server.call(token, "POST", `/v1/workspaces/${ws}/changes`, { baseCommit: null, message, ops: [{ op: "put", path, content: `# ${message}`, baseHash: null }] });
  expect(r.status).toBe(201);
}

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  ana = server.person("ana@example.org", "Ana Ruiz");
  bo = server.person("bo@example.org", "Bo Lind");
  dee = server.person("dee@example.org", "Dee Park");
  for (const [slug, name] of [["alpha", "ALPHA"], ["beta", "BETA"]]) {
    expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug, name })).status).toBe(201);
  }
  expect((await server.call(server.adminToken, "PUT", "/v1/workspaces/alpha/members/ana@example.org", { role: "editor" })).status).toBe(200);
  expect((await server.call(server.adminToken, "PUT", "/v1/workspaces/beta/members/bo@example.org", { role: "reader" })).status).toBe(200);
  await write(server.adminToken, "alpha", "start.md", "Start alpha");
  await write(server.adminToken, "beta", "start.md", "Start beta");
  await write(ana.token, "alpha", "ana.md", "Ana's first note");
  expect((await server.call(server.adminToken, "POST", "/v1/admin/users/invitations", { email: "inv@example.org", name: "Ivo Nash" })).status).toBe(201);
  expect((await server.call(server.adminToken, "PUT", "/v1/workspaces/alpha/members/inv@example.org", { role: "reader" })).status).toBe(200);
  expect((await server.call(server.adminToken, "POST", `/v1/admin/users/${dee.id}/disable`)).status).toBe(200);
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

const rows = (page: Page) => page.locator(".people-table tbody tr");

test("People lists every account for a server admin, and a person's page their workspaces and recent changes", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.getByRole("link", { name: "People", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "People" }).waitFor();
    expect(await rows(page).count()).toBe(5);
    expect(await rows(page).filter({ hasText: "dee@example.org" }).innerText()).toContain("Disabled");
    expect(await rows(page).filter({ hasText: "ana@example.org" }).innerText()).toContain("ALPHA");
    expect(await rows(page).filter({ hasText: "bo@example.org" }).innerText()).toContain("BETA");
    await page.locator("#people-filter").fill("bo@");
    expect(await page.locator(".people-table tbody tr:not([hidden])").count()).toBe(1);
    await page.locator("#people-filter").fill("");

    await page.getByRole("link", { name: "Ana Ruiz" }).click();
    await page.getByRole("heading", { level: 1, name: "Ana Ruiz" }).waitFor();
    expect(new URL(page.url()).hash).toBe(`#/people/${ana.id}`);
    expect(await page.locator(".admin-table").first().innerText()).toMatch(/ALPHA\s+Editor/);
    const recent = page.locator(".commits");
    expect(await recent.innerText()).toContain("Ana's first note");
    expect(await recent.innerText()).toContain("in ALPHA");
    expect(await recent.innerText()).not.toContain("Start alpha");
  } finally {
    await page.close();
  }
}, 20_000);

test("someone who isn't a server admin sees every account that isn't disabled, the workspaces they share, and no Admin", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page, ana.token);
    await page.getByRole("link", { name: "People", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "People" }).waitFor();
    await page.getByText("Everyone with an account in this Fontego.").waitFor();
    expect(await page.locator(".people-table thead th").allInnerTexts()).toEqual(["Person", "Workspaces you share"]);
    const text = await page.locator(".people-table").innerText();
    expect(text).toContain("admin@example.org");
    expect(text).toContain("Ana Ruiz");
    expect(text).toContain("Ivo Nash");
    expect(text).not.toContain("Dee Park");
    // Bo shares nothing with her: he is there, with no workspace, and his own aren't named
    expect(await rows(page).filter({ hasText: "bo@example.org" }).innerText()).toContain("—");
    expect(text).not.toContain("BETA");
    expect(await page.locator(".sidebar").getByRole("link", { name: "Admin" }).count()).toBe(0);
    expect(await page.locator("#invite-email").count()).toBe(0);

    await page.getByRole("link", { name: "Bo Lind" }).click();
    await page.getByRole("heading", { level: 1, name: "Bo Lind" }).waitFor();
    await page.getByRole("heading", { level: 2, name: "Workspaces you share" }).waitFor();
    await page.getByText("None yet.").waitFor();
    // Status, last activity, sessions and managing the account are for server admins
    expect(await page.locator(".person-head .badge").count()).toBe(0);
    expect(await page.getByText("Last active").count()).toBe(0);
    expect(await page.locator("#edit-email").count()).toBe(0);
    expect(await page.getByRole("button", { name: "Delete…" }).count()).toBe(0);
    // A disabled account is not there for her, as one that was never there
    await page.goto(`${server.url}/#/people/${dee.id}`);
    await page.getByText("This person has no account here, or it was removed.").waitFor();
    await page.goto(`${server.url}/#/admin`);
    await page.getByText("This page is for the server admins of this Fontego.").waitFor();
  } finally {
    await page.close();
  }
}, 20_000);

test("Access says whether each member can sign in yet and when they last came; its admins pick from everyone with an account", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page, ana.token);
    await page.goto(`${server.url}/#/w/alpha?tab=access`);
    const list = page.locator(".member-list");
    await list.waitFor();
    expect(await list.locator("li").filter({ hasText: "Ivo Nash" }).innerText()).toContain("Invited, no password yet");
    expect(await list.locator("li").filter({ hasText: "Ana Ruiz" }).innerText()).toMatch(/Active (just now|\d+ min ago)/);
    await page.close();

    const admin = await browser.newPage();
    await signIn(admin);
    await admin.goto(`${server.url}/#/w/alpha?tab=access`);
    await admin.locator("#add-email").waitFor();
    const offered = await admin.locator("#add-people option").evaluateAll((os) => os.map((o) => (o as unknown as { value: string }).value));
    expect(offered).toEqual(["bo@example.org"]);
    // The server admin made alpha, so they are its only admin: nothing offers them a change that would be refused
    const mine = admin.locator(".member-list li").filter({ hasText: "(you)" });
    expect(await mine.locator("select").count()).toBe(0);
    expect(await mine.getByRole("button", { name: "Remove" }).count()).toBe(0);
    expect(await admin.locator(".only-admin").innerText()).toContain("Admin is its only admin");
    const anaRow = admin.locator(".member-list li").filter({ hasText: "Ana Ruiz" });
    expect(await anaRow.getByRole("button", { name: "Remove" }).count()).toBe(1);
    // Once Ana is an admin too, either can be changed
    await anaRow.locator("select").selectOption("admin");
    await admin.locator(".notice").filter({ hasText: "ana@example.org is admin in alpha." }).waitFor();
    await admin.locator(".member-list li").filter({ hasText: "(you)" }).locator("select").waitFor();
    expect(await admin.locator(".only-admin").count()).toBe(0);
    await admin.close();
  } finally {
    if (!page.isClosed()) await page.close();
  }
}, 20_000);

test("Activity puts the changes of every workspace together, with a filter for each one", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.getByRole("link", { name: "Activity", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "Activity" }).waitFor();
    const list = page.locator(".history .commits");
    expect(await list.first().innerText()).toContain("Ana's first note");
    expect(await page.locator(".history").innerText()).toContain("Start beta");
    // The filter asks the API again, for that workspace
    await page.locator("#f-ws").selectOption("beta");
    await page.waitForFunction(() => (globalThis as unknown as { document: { querySelectorAll(s: string): { length: number } } }).document.querySelectorAll(".history .commits > li").length === 1);
    expect(await page.locator(".history .commits").innerText()).toContain("in BETA");
  } finally {
    await page.close();
  }
}, 20_000);

test("Admin keeps sessions, mail, the calls to the API and settings; its old People and Workspaces links still lead somewhere", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/admin`);
    await page.getByRole("heading", { level: 1, name: "Admin" }).waitFor();
    expect(await page.locator(".tabs .tab").allInnerTexts()).toEqual(["Sessions and tokens", "Mail", "Tags", "Activity", "Settings"]);
    await page.getByText("(this browser)").waitFor();
    await page.goto(`${server.url}/#/admin/people`);
    await page.getByRole("heading", { level: 1, name: "People" }).waitFor();
    await page.goto(`${server.url}/#/admin/workspaces`);
    await page.getByRole("heading", { level: 1, name: "Workspaces" }).waitFor();
  } finally {
    await page.close();
  }
}, 20_000);

test("deleting an account takes typing its email again, on the person's page, and nothing asks in a dialog", async () => {
  const page = await browser.newPage();
  page.on("dialog", (d) => {
    throw new Error(`a dialog opened: ${d.message()}`);
  });
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/people?invite=1`);
    await page.locator("#invite-email:focus").waitFor();
    await page.locator("#invite-email").fill("cy@example.org");
    await page.locator("#invite-name").fill("Cy Moss");
    await page.getByRole("button", { name: "Invite", exact: true }).click();
    await page.getByText("Pass this link to cy@example.org yourself").waitFor();

    await page.getByRole("link", { name: "Cy Moss" }).click();
    await page.getByRole("heading", { level: 1, name: "Cy Moss" }).waitFor();
    await page.getByRole("button", { name: "Delete…" }).click();
    await page.locator("#del-confirm").fill("someone@example.org");
    await page.getByRole("button", { name: "Delete for good" }).click();
    await page.getByRole("heading", { level: 1, name: "Cy Moss" }).waitFor();
    await page.locator("#del-confirm").fill("cy@example.org");
    await page.getByRole("button", { name: "Delete for good" }).click();
    await page.getByText("cy@example.org no longer has an account here.").waitFor();
    expect(new URL(page.url()).hash).toBe("#/people");
    const users = (await server.call(server.adminToken, "GET", "/v1/admin/users")).data.users as Array<{ email: string }>;
    expect(users.map((u) => u.email)).not.toContain("cy@example.org");
  } finally {
    await page.close();
  }
}, 20_000);
