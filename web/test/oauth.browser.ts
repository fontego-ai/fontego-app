// An app connecting through OAuth, in a real browser (headless Chromium): the page it sends its person to (who asks,
// where the answer goes, what it asks for, and what the person gives it), the way back to the app with the code, and
// the app in Your account and Admin, disconnected in place. Nothing asks in a dialog. The app's own site is played by
// the test (page.route), so the browser never leaves this machine.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { chromium, type Browser, type Page } from "playwright";
import { ClientFetchError } from "../../server/src/oauth/fetch-client.ts";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";

const CLIENT = "https://app.example.net/oauth/client.json";
const BACK = "https://app.example.net/callback";
const DOCUMENT = {
  client_id: CLIENT,
  client_name: "Helper",
  redirect_uris: [BACK, "http://localhost/cb"],
  grant_types: ["authorization_code", "refresh_token"],
  token_endpoint_auth_method: "none",
};
/** Where the screenshots go, to compare with the mockup: FONTEGO_SHOTS=<folder> bun run test:browser oauth keeps them */
const SHOTS = process.env.FONTEGO_SHOTS ?? "";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number };
let resource = "";

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer({
    clientDocuments: async (url) => {
      if (url !== CLIENT) throw new ClientFetchError("It answered 404, not the document.");
      return { body: JSON.stringify(DOCUMENT), maxAge: null };
    },
  });
  resource = `${new URL(server.ctx.config.publicUrl).origin}/mcp`;
  ana = server.person("ana@example.org", "Ana Ruiz");
  for (const slug of ["team", "other", "solo"]) expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug, name: slug[0]!.toUpperCase() + slug.slice(1) })).status).toBe(201);
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/members/ana@example.org", { role: "editor" });
  await server.call(server.adminToken, "PUT", "/v1/workspaces/other/members/ana@example.org", { role: "reader" });
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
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

/** The app's own site: where the browser comes back, which the test reads instead of the network */
async function appSite(page: Page): Promise<() => URL | null> {
  let landed: URL | null = null;
  await page.route(/^(https:\/\/app\.example\.net|http:\/\/localhost:53682)\//, (route) => {
    landed = new URL(route.request().url());
    return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>The app</title><p>Back in the app" });
  });
  return () => landed;
}

const verifier = () => randomBytes(32).toString("base64url");
const authorizeUrl = (v: string, over: Record<string, string> = {}) =>
  `${server.url}/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: CLIENT,
    redirect_uri: BACK,
    code_challenge: createHash("sha256").update(v).digest("base64url"),
    code_challenge_method: "S256",
    state: "st-1",
    scope: "read write",
    resource,
    ...over,
  })}`;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
};

test("an app asks to connect: who, where the answer goes, and what she gives it; back to the app with a code", async () => {
  const page = await open(ana.token, 1440);
  try {
    const landed = await appSite(page);
    const v = verifier();
    await page.goto(authorizeUrl(v));
    await page.getByRole("heading", { level: 1, name: "Connect an app to Fontego?" }).waitFor();
    const card = page.locator(".login-card");
    await expect(card.innerText()).resolves.toContain("An app from app.example.net, which calls itself Helper, wants to work on Fontego as ana@example.org, through MCP.");
    await expect(card.innerText()).resolves.toContain("Your answer goes back to app.example.net. Allow it only if you just started connecting it from there.");
    // Her workspaces to choose from; only reading to start with, as a token, though the app asked to write too
    await expect(card.locator("input[name=ws]").evaluateAll((els) => els.map((e) => (e as unknown as { value: string }).value))).resolves.toEqual(["other", "team"]);
    await expect(card.getByLabel("Read only").isChecked()).resolves.toBe(true);
    await expect(card.getByLabel("Read and write").isChecked()).resolves.toBe(false);
    await expect(page.locator("#app-days").inputValue()).resolves.toBe("90");
    await shot(page, "authorize-1440");

    // Nothing goes until she says which workspaces
    await card.getByRole("button", { name: "Allow", exact: true }).click();
    await card.getByText("Say which workspaces it reaches").waitFor();
    await card.getByLabel("Only these:").check();
    await card.getByRole("button", { name: "Allow", exact: true }).click();
    await card.getByText("Tick at least one workspace").waitFor();
    await card.getByLabel("Team").check();
    await page.locator("#app-days").selectOption("30");
    await card.getByRole("button", { name: "Allow", exact: true }).click();

    await page.waitForURL((u) => u.host === "app.example.net");
    const back = landed()!;
    expect(back.origin + back.pathname).toBe(BACK);
    expect(back.searchParams.get("state")).toBe("st-1");
    expect(back.searchParams.get("iss")).toBe(new URL(server.ctx.config.publicUrl).origin);
    // The app swaps the code: what she gave it, and nothing more
    const t = await fetch(`${server.url}/v1/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code")!, code_verifier: v, redirect_uri: BACK, client_id: CLIENT, resource }),
    }).then((r) => r.json() as Promise<any>);
    expect(t.scope).toBe("read");
    const who = await server.ctx.identity.authenticate(new Request(`${server.url}/mcp`, { headers: { authorization: `Bearer ${t.access_token}` } }));
    expect(who?.credential).toMatchObject({ type: "app", label: "Helper", scope: { workspaces: ["team"], access: "read" } });
  } finally {
    await page.close();
  }
});

test("refused: back to the app with access_denied", async () => {
  const page = await open(ana.token);
  try {
    const landed = await appSite(page);
    await page.goto(authorizeUrl(verifier()));
    await page.getByRole("button", { name: "Don’t allow" }).click();
    await page.waitForURL((u) => u.host === "app.example.net");
    expect(landed()!.searchParams.get("error")).toBe("access_denied");
  } finally {
    await page.close();
  }
});

test("an app on this computer warns; one that asks only to read can't be given more", async () => {
  const page = await open(ana.token, 390);
  try {
    await page.goto(authorizeUrl(verifier(), { redirect_uri: "http://localhost:53682/cb", scope: "read" }));
    const card = page.locator(".login-card");
    await card.getByText("It runs on this computer: your answer goes back to localhost:53682.").waitFor();
    await expect(card.getByLabel("Read and write").count()).resolves.toBe(0);
    await expect(card.getByLabel("Read only").isChecked()).resolves.toBe(true);
    await shot(page, "authorize-local-390");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(authorizeUrl(verifier()));
    await page.getByRole("heading", { level: 1, name: "Connect an app to Fontego?" }).waitFor();
    await shot(page, "authorize-390");
  } finally {
    await page.close();
  }
});

test("an app that can't connect: the page says why, and only goes back to the app when the address is its own", async () => {
  const page = await open(ana.token);
  try {
    await page.goto(authorizeUrl(verifier(), { redirect_uri: "https://evil.example.org/cb" }));
    await page.getByRole("heading", { level: 1, name: "This app can’t connect" }).waitFor();
    await page.getByText("Nothing was sent back to it.").waitFor();
    await expect(page.getByRole("link", { name: "Go back to the app" }).count()).resolves.toBe(0);
    await shot(page, "authorize-error-1280");

    // A request that names its address back twice isn't read as either
    await page.goto(`${authorizeUrl(verifier())}&redirect_uri=${encodeURIComponent("https://evil.example.org/cb")}`);
    await page.getByText("The request names redirect_uri more than once").waitFor();
    await expect(page.getByRole("link", { name: "Go back to the app" }).count()).resolves.toBe(0);

    await page.goto(authorizeUrl(verifier(), { code_challenge_method: "plain" }));
    await page.getByRole("heading", { level: 1, name: "This app can’t connect" }).waitFor();
    const back = new URL((await page.getByRole("link", { name: "Go back to the app" }).getAttribute("href"))!);
    expect([back.origin + back.pathname, back.searchParams.get("error"), back.searchParams.get("state")]).toEqual([BACK, "invalid_request", "st-1"]);
  } finally {
    await page.close();
  }
});

test("Your account and Admin list connected apps, and disconnect them in place", async () => {
  // One more for Ana, made the way the page does it
  const v = verifier();
  const q = new URL(authorizeUrl(v)).searchParams;
  const cookie = (await fetch(`${server.url}/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: (await server.call(ana.token, "POST", "/v1/session/code")).data.code }),
  })).headers.get("set-cookie")!.split(";")[0]!;
  const made = await fetch(`${server.url}/v1/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, "x-requested-with": "fontego-web" },
    body: JSON.stringify({ ...Object.fromEntries(q), approve: true, all: true, access: "write" }),
  }).then((r) => r.json() as Promise<any>);
  const code = new URL(made.redirect).searchParams.get("code")!;
  await fetch(`${server.url}/v1/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: v, redirect_uri: BACK, client_id: CLIENT }),
  });

  const page = await open(ana.token, 1440);
  try {
    await page.goto(`${server.url}/#/account`);
    const section = page.locator("section", { has: page.getByRole("heading", { name: "Connected apps", exact: true }) });
    const rows = section.locator("tbody tr");
    await rows.first().waitFor();
    await expect(rows.count()).resolves.toBe(2);
    await expect(section.innerText()).resolves.toContain("fontego account apps disconnect ID");
    const all = rows.filter({ hasText: "All" });
    await expect(all.innerText()).resolves.toContain("Helper");
    await expect(all.innerText()).resolves.toContain("app.example.net");
    await expect(all.innerText()).resolves.toContain("Read and write");
    await section.scrollIntoViewIfNeeded();
    if (SHOTS) await section.screenshot({ path: join(SHOTS, "account-apps-1440.png") });
    await all.getByRole("button", { name: "Disconnect" }).click();
    await page.locator(".notice.ok").getByText("Disconnected Helper (app.example.net): it can’t reach anything now.").waitFor();
    await expect(page.locator("section", { has: page.getByRole("heading", { name: "Connected apps", exact: true }) }).locator("tbody tr").count()).resolves.toBe(1);
  } finally {
    await page.close();
  }

  const admin = await open(server.adminToken, 1440);
  try {
    await admin.goto(`${server.url}/#/admin`);
    const section = admin.locator("section", { has: admin.getByRole("heading", { name: "Connected apps", exact: true }) });
    const row = section.locator("tbody tr", { hasText: "ana@example.org" });
    await row.waitFor();
    await expect(section.innerText()).resolves.toContain("fontego admin apps disconnect ID");
    await section.scrollIntoViewIfNeeded();
    if (SHOTS) await section.screenshot({ path: join(SHOTS, "admin-apps-1440.png") });
    await row.getByRole("button", { name: "Disconnect" }).click();
    await admin.locator(".notice.ok").getByText("Disconnected Helper (app.example.net) of ana@example.org").waitFor();
    await section.getByText("No connected apps.").waitFor();
  } finally {
    await admin.close();
  }
  expect((await server.call(ana.token, "GET", "/v1/me/apps")).data.apps).toEqual([]);
});

