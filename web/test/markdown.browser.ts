// In a real browser (2026-11-29): a Markdown file shows its images when they are files of the same workspace, by a
// path from the file or from the top, and fetches nothing else: a web address is a link to it, a data: image or a
// path that leaves the workspace only its text.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number };

// A 1×1 PNG
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const GUIDE = [
  "# The guide",
  "",
  "From the file: ![Sign in](capturas/1.png)",
  "",
  "From the top: ![The list](/guide/capturas/2.png)",
  "",
  "A link around one: [![Bigger](capturas/1.png)](capturas/1.png)",
  "",
  "Not these: ![Remote](https://example.org/x.png) ![Inline](data:image/png;base64,AAAA) ![Outside](../../../x.png) ![Notes](notes.md)",
  "",
].join("\n");

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  ana = server.person("ana@example.org", "Ana");
  expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug: "team", name: "Team" })).status).toBe(201);
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/members/ana@example.org", { role: "reader" });
  for (const path of ["guide/capturas/1.png", "guide/capturas/2.png"]) {
    expect((await server.call(server.adminToken, "PUT", `/v1/workspaces/team/files/${path}`, { contentBase64: PNG })).status).toBe(201);
  }
  await server.call(server.adminToken, "PUT", "/v1/workspaces/team/files/guide/LEEME.md", { content: GUIDE });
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

/** The page as the browser sees it, without the DOM's types here (the web's strict CSP allows no string to evaluate) */
type Img = { complete: boolean; naturalWidth: number };
type Doc = { document: { querySelectorAll(s: string): ArrayLike<Img> } };

test("its images of the same workspace show, loaded with the session; nothing else is fetched", async () => {
  const page = await browser.newPage();
  const outside: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).origin !== new URL(server.url).origin) outside.push(r.url());
  });
  try {
    await signIn(page);
    await page.goto(`${server.url}/#/w/team/f/guide/LEEME.md`);
    await page.getByRole("heading", { name: "The guide" }).waitFor();
    const images = page.locator(".md img.md-image");
    // At the revision the page shows, as the file around them
    const at = `?rev=${(await server.call(ana.token, "GET", "/v1/workspaces/team")).data.head}`;
    expect(await images.evaluateAll((all) => all.map((i) => [i.getAttribute("alt"), i.getAttribute("src")]))).toEqual([
      ["Sign in", `/v1/workspaces/team/files/guide/capturas/1.png${at}`],
      ["The list", `/v1/workspaces/team/files/guide/capturas/2.png${at}`],
      ["Bigger", `/v1/workspaces/team/files/guide/capturas/1.png${at}`],
    ]);
    // Each one loaded: the browser had its bytes, through the cookie, under the page's CSP
    await page.waitForFunction(() => Array.from((globalThis as unknown as Doc).document.querySelectorAll(".md img.md-image")).every((i) => i.complete && i.naturalWidth === 1));
    // The one in a link opens the file
    expect(await page.locator(".md a", { has: page.locator("img") }).getAttribute("href")).toContain("guide/capturas/1.png");

    // What isn't the workspace's: a link to the web address, the text of the rest
    expect(await page.locator(".md a", { hasText: "Remote" }).getAttribute("href")).toBe("https://example.org/x.png");
    for (const text of ["Inline", "Outside", "Notes"]) expect(await page.locator(".md .md-link-text", { hasText: text }).count()).toBe(1);
    expect(await page.locator(".md img").count()).toBe(3);
    expect(outside).toEqual([]);
  } finally {
    await page.close();
  }
});
