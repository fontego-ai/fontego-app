// Tokens in a real browser (headless Chromium): yours on Your account (made in place, the secret shown once at the top,
// listed, revoked) and everyone's in Admin. Nothing asks in a dialog, and the sign-in page no longer takes a token.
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
  for (const slug of ["team", "other", "solo"]) expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug, name: slug[0]!.toUpperCase() + slug.slice(1) })).status).toBe(201);
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/members/ana@example.org", { role: "editor" });
  await server.call(server.adminToken, "PUT", "/v1/workspaces/other/members/ana@example.org", { role: "reader" });
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/members/bo@example.org", { role: "reader" });
});

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

async function open(token: string, width = 1280): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  page.setDefaultTimeout(5000);
  page.on("dialog", (d) => {
    throw new Error(`a dialog opened: ${d.message()}`);
  });
  const code = await server.call(token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { level: 1, name: "Workspaces", exact: true }).waitFor();
  return page;
}

const tokensOf = (page: Page) => page.locator("section", { has: page.getByRole("heading", { name: "Tokens", exact: true }) });

test("Your account › Tokens: made in place, the secret once at the top, listed and revoked", async () => {
  const page = await open(ana.token);
  try {
    await page.goto(`${server.url}/#/account`);
    const section = tokensOf(page);
    await section.getByText("No tokens yet.").waitFor();
    const command = section.locator(".cli-line code").first();
    await expect(command.innerText()).resolves.toBe("fontego account tokens create NAME --workspaces WS --days 90");
    // Only the workspaces she is a member of to choose from
    await expect(section.locator("input[name=ws]").evaluateAll((els) => els.map((e) => (e as unknown as { value: string }).value))).resolves.toEqual(["other", "team"]);

    // Nothing is sent until it says which workspaces it reaches
    await page.locator("#tok-name").fill("Website deploy");
    await section.getByRole("button", { name: "Create token" }).click();
    await section.getByText("Say which workspaces it reaches").waitFor();
    expect((await server.call(ana.token, "GET", "/v1/me/tokens")).data.tokens).toEqual([]);

    await section.getByLabel("Only these:").check();
    await section.getByLabel("Team").check();
    await section.getByLabel("Read and write").check();
    await page.locator("#tok-days").selectOption("30");
    await expect(command.innerText()).resolves.toBe('fontego account tokens create "Website deploy" --workspaces team --write --days 30');
    await section.getByRole("button", { name: "Create token" }).click();

    const notice = page.locator(".notice.ok");
    await notice.getByText("Your token “Website deploy”. It shows only this once: copy it now.").waitFor();
    const secret = await notice.locator(".copyable code").innerText();
    expect(secret).toStartWith("fontego_pat_");
    expect((await server.call(secret, "GET", "/v1/workspaces")).data.workspaces.map((w: any) => w.slug)).toEqual(["team"]);
    const row = section.locator("tbody tr", { hasText: "Website deploy" });
    await expect(row.innerText()).resolves.toContain(`${secret.slice(0, 18)}…`);
    await expect(row.innerText()).resolves.toContain("Read and write");
    await expect(row.innerText()).resolves.toContain("in 30 days");
    await expect(row.innerText()).resolves.toContain("never");

    // Once: drawn again, the page doesn't have it
    await page.reload();
    await tokensOf(page).locator("tbody tr", { hasText: "Website deploy" }).waitFor();
    await expect(page.locator("main").innerText()).resolves.not.toContain(secret);

    await tokensOf(page).locator("tbody tr", { hasText: "Website deploy" }).getByRole("button", { name: "Revoke" }).click();
    await page.getByText("Revoked the token “Website deploy”: it no longer works.").waitFor();
    await tokensOf(page).getByText("No tokens yet.").waitFor();
    expect((await server.call(secret, "GET", "/v1/me")).status).toBe(401);
    await page.getByText("fontego account tokens revoke ID").waitFor();
  } finally {
    await page.close();
  }
}, 30_000);

test("a token that can't be made says why in the form, and keeps what was filled in", async () => {
  const cy = server.person("cy@example.org", "Cy");
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/members/cy@example.org", { role: "editor" });
  for (let i = 0; i < 50; i++) server.token(cy.id, { name: `t${i}`, access: "read" });
  const page = await open(cy.token);
  try {
    await page.goto(`${server.url}/#/account`);
    const section = tokensOf(page);
    await page.locator("#tok-name").fill("One too many");
    await section.getByLabel("Only these:").check();
    await section.getByLabel("Team").check();
    await section.getByRole("button", { name: "Create token" }).click();
    await section.locator(".form-error").getByText("You have 50 tokens that still work").waitFor();
    await expect(page.locator("#tok-name").inputValue()).resolves.toBe("One too many");
    await expect(section.getByLabel("Team").isChecked()).resolves.toBe(true);
    await expect(section.getByRole("button", { name: "Create token" }).isEnabled()).resolves.toBe(true);
  } finally {
    await page.close();
  }
}, 30_000);

test("Admin › Sessions and tokens: everyone's, with whose, what each reaches, when it ends and who made it", async () => {
  const made = await server.call(server.adminToken, "POST", "/v1/admin/users/bo@example.org/tokens", { name: "Bo's sync", workspaces: "team", expiresInDays: 3 });
  expect(made.status).toBe(201);
  server.token(ana.id, { name: "Nightly backup", workspaces: "all", access: "read" });
  const page = await open(server.adminToken);
  try {
    await page.goto(`${server.url}/#/admin`);
    const section = tokensOf(page);
    const bos = section.locator("tbody tr", { hasText: "Bo's sync" });
    await bos.waitFor();
    const text = await bos.innerText();
    for (const part of ["bo@example.org", "Made by Admin, a server admin", "team", "Read only", "in 3 days", "Ends soon"]) expect(text).toContain(part);
    await expect(section.locator("tbody tr", { hasText: "Nightly backup" }).innerText()).resolves.toContain("All");
    await expect(page.locator("main").innerText()).resolves.not.toContain("don't expire");
    await bos.getByRole("button", { name: "Revoke" }).click();
    await page.getByText("Revoked the token “Bo's sync” of bo@example.org: it no longer works.").waitFor();
    expect((await server.call(made.data.token, "GET", "/v1/me")).status).toBe(401);
  } finally {
    await page.close();
  }
}, 30_000);

test("the sign-in page takes an email and a password, never a token", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${server.url}/#/login`);
    await page.getByRole("heading", { level: 1, name: "Sign in" }).waitFor();
    await expect(page.locator("main, body").first().innerText()).resolves.not.toContain("token");
    await page.getByText("fontego open").waitFor();
  } finally {
    await page.close();
  }
}, 20_000);
