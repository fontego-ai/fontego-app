// The sidebar's own pages in a real browser (headless Chromium): People and a person's page, Activity with every
// workspace together, and what is left in Admin. A server admin and someone who isn't see different things.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number };
let bo: { token: string; id: number };

async function write(token: string, ws: string, path: string, message: string) {
  const r = await server.call(token, "POST", `/v1/workspaces/${ws}/changes`, { baseCommit: null, message, ops: [{ op: "put", path, content: `# ${message}`, baseHash: null }] });
  expect(r.status).toBe(201);
}

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  ana = server.person("ana@example.org", "Ana Ruiz");
  bo = server.person("bo@example.org", "Bo Lind");
  for (const [slug, name] of [["alpha", "ALPHA"], ["beta", "BETA"]]) {
    expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug, name })).status).toBe(201);
  }
  expect((await server.call(server.adminToken, "PUT", "/v1/workspaces/alpha/members/ana@example.org", { role: "editor" })).status).toBe(200);
  expect((await server.call(server.adminToken, "PUT", "/v1/workspaces/beta/members/bo@example.org", { role: "reader" })).status).toBe(200);
  await write(server.adminToken, "alpha", "start.md", "Start alpha");
  await write(server.adminToken, "beta", "start.md", "Start beta");
  await write(ana.token, "alpha", "ana.md", "Ana's first note");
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
    await expect(rows(page).count()).resolves.toBe(3);
    await expect(rows(page).filter({ hasText: "ana@example.org" }).innerText()).resolves.toContain("ALPHA");
    await expect(rows(page).filter({ hasText: "bo@example.org" }).innerText()).resolves.toContain("BETA");
    await page.locator("#people-filter").fill("bo@");
    await expect(page.locator(".people-table tbody tr:not([hidden])").count()).resolves.toBe(1);
    await page.locator("#people-filter").fill("");

    await page.getByRole("link", { name: "Ana Ruiz" }).click();
    await page.getByRole("heading", { level: 1, name: "Ana Ruiz" }).waitFor();
    expect(new URL(page.url()).hash).toBe(`#/people/${ana.id}`);
    await expect(page.locator(".admin-table").first().innerText()).resolves.toMatch(/ALPHA\s+Editor/);
    const recent = page.locator(".commits");
    await expect(recent.innerText()).resolves.toContain("Ana's first note");
    await expect(recent.innerText()).resolves.toContain("in ALPHA");
    await expect(recent.innerText()).resolves.not.toContain("Start alpha");
  } finally {
    await page.close();
  }
}, 20_000);

test("someone who isn't a server admin sees the people they share a workspace with, and no Admin", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page, ana.token);
    await page.getByRole("link", { name: "People", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "People" }).waitFor();
    const text = await page.locator(".people-table").innerText();
    expect(text).toContain("admin@example.org");
    expect(text).toContain("Ana Ruiz");
    expect(text).not.toContain("Bo Lind");
    await expect(page.locator(".sidebar").getByRole("link", { name: "Admin" }).count()).resolves.toBe(0);
    await expect(page.locator("#invite-email").count()).resolves.toBe(0);
    // Bo shares nothing with Ana: his page is not there for her
    await page.goto(`${server.url}/#/people/${bo.id}`);
    await page.getByText("This person has no account here, or it was removed.").waitFor();
    await page.goto(`${server.url}/#/admin`);
    await page.getByText("This page is for the server admins of this Fontego.").waitFor();
  } finally {
    await page.close();
  }
}, 20_000);

test("Activity puts the changes of every workspace together, with a filter for each one", async () => {
  const page = await browser.newPage();
  try {
    await signIn(page);
    await page.getByRole("link", { name: "Activity", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "Activity" }).waitFor();
    const list = page.locator(".history .commits");
    await expect(list.first().innerText()).resolves.toContain("Ana's first note");
    await expect(page.locator(".history").innerText()).resolves.toContain("Start beta");
    await page.locator("#f-ws").selectOption("beta");
    await expect(page.locator(".history .commits > li").count()).resolves.toBe(1);
    await expect(page.locator(".history .commits").innerText()).resolves.toContain("in BETA");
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
    await expect(page.locator(".tabs .tab").allInnerTexts()).resolves.toEqual(["Sessions and tokens", "Mail", "Activity", "Settings"]);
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
