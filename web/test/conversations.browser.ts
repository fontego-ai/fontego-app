// The Conversations tab in a real browser (headless Chromium): the list with what is new for each person, one
// conversation with who wrote each message (the person, the agent, from where) in Markdown, writing in it from the
// browser while agents write from their machines, the conversation and the list coming up to date by themselves
// without losing what is typed, closing and opening it again, opening one and deleting it, and the server's switch,
// on by default, in Admin › Settings › Conversations.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { signedIn as cliSession, startTestServer, type TestServer } from "../../server/test/helpers.ts";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number }; // editor: her agent opens the conversation from her laptop
let bea: { token: string; id: number }; // editor: answers in it
let rita: { token: string; id: number }; // reader
let anaLaptop: string;
let id: number;

const base = "/v1/workspaces/team/conversations";

/** A call as Ana's agent makes it: her laptop's CLI session, naming the agent */
async function anaAgent(method: string, path: string, body?: unknown) {
  const res = await fetch(server.url + path, {
    method,
    headers: { authorization: `Bearer ${anaLaptop}`, "content-type": "application/json", "fontego-agent": "claude-code" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as any };
}

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  ana = server.person("ana@example.org", "Ana Ruiz");
  bea = server.person("bea@example.org", "Bea Marín");
  rita = server.person("rita@example.org", "Rita");
  anaLaptop = cliSession(server.ctx, ana.id, "ana-laptop");
  expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug: "team", name: "Team" })).status).toBe(201);
  for (const [who, role] of [["ana", "editor"], ["bea", "editor"], ["rita", "reader"]]) {
    await server.call(server.adminToken, "PUT", `/v1/workspaces/team/members/${who}@example.org`, { role });
  }
  const started = await anaAgent("POST", base, {
    title: "Spring menu prices",
    text: "Who updates the **spring** menu prices? The draft is in [the brief](clients/harbor/brief.md).",
  });
  expect(started.status).toBe(201);
  id = started.data.conversation.id;
  expect((await server.call(bea.token, "POST", `${base}/${id}/messages`, { text: "I will, by Friday." })).status).toBe(201);
  // A closed one, which shows only on asking
  const old = await anaAgent("POST", base, { title: "Old prices", text: "Done." });
  await anaAgent("PUT", `${base}/${old.data.conversation.id}/closed`);
});

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

async function signedIn(token: string, at: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const code = await server.call(token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { name: "Workspaces", exact: true }).waitFor();
  await page.goto(`${server.url}/${at}`);
  const user = (await server.ctx.identity.authenticate(new Request(server.url, { headers: { authorization: `Bearer ${token}` } })))!.user.id;
  const end = Date.now() + 6000;
  while (server.ctx.live.streams.count(user, "person") === 0) {
    if (Date.now() > end) throw new Error("the page never listened");
    await Bun.sleep(25);
  }
  return { context, page };
}

const rows = (page: Page) => page.locator(".conversations > li");

test("the list: what is new for you, who is in it, its last message; closed ones on asking; the command under it", async () => {
  const { context, page } = await signedIn(rita.token, "#/w/team");
  try {
    await page.getByRole("link", { name: "Conversations" }).click();
    await rows(page).first().waitFor();
    await expect(rows(page).count()).resolves.toBe(1);
    const row = rows(page).first();
    await expect(row.locator(".conv-title").innerText()).resolves.toContain("Spring menu prices");
    await expect(row.locator(".badge.new").innerText()).resolves.toBe("2 new");
    const meta = await row.locator(".commit-meta").innerText();
    for (const part of ["2 messages", "Bea Marín", "Ana Ruiz"]) expect(meta).toContain(part);
    await expect(row.locator(".conv-last").innerText()).resolves.toBe("Bea Marín: I will, by Friday.");
    await expect(page.locator(".cli-line").last().innerText()).resolves.toBe("In the terminal: fontego conversations --workspace team");
    await page.getByLabel("Show closed").check();
    await rows(page).nth(1).waitFor();
    await expect(page.locator(".cli-line").last().innerText()).resolves.toBe("In the terminal: fontego conversations --workspace team --all");
    await expect(rows(page).filter({ hasText: "Old prices" }).locator(".badge").first().innerText()).resolves.toBe("Closed");
  } finally {
    await context.close();
  }
}, 30_000);

test("a reader reads one: who wrote each, with which agent and from where, in Markdown; what was new, marked", async () => {
  const { context, page } = await signedIn(rita.token, `#/w/team?tab=conversations&conversation=${id}`);
  try {
    const messages = page.locator(".conv-messages > li");
    await messages.first().waitFor();
    await expect(page.locator(".conv-heading").innerText()).resolves.toBe("Spring menu prices");
    const first = messages.first();
    await expect(first.locator(".conv-entry-head strong").innerText()).resolves.toBe("Ana Ruiz");
    await expect(first.locator(".agent-mark").innerText()).resolves.toBe("claude-code");
    await expect(first.locator(".conv-via").innerText()).resolves.toBe("on ana-laptop");
    await expect(first.locator(".conv-text strong").innerText()).resolves.toBe("spring");
    const link = first.locator(".conv-text a", { hasText: "the brief" });
    expect(await link.getAttribute("href")).toContain("clients/harbor/brief.md");
    await expect(messages.nth(1).locator(".agent-mark").count()).resolves.toBe(0);
    await expect(page.locator(".conv-message.unread").count()).resolves.toBe(2);
    // A reader writes in it and closes it, but never deletes it
    await expect(page.locator("#conv-text").count()).resolves.toBe(1);
    await expect(page.getByRole("button", { name: "Close", exact: true }).count()).resolves.toBe(1);
    await expect(page.getByRole("button", { name: "Delete" }).count()).resolves.toBe(0);
    // Read now: nothing new for her in the list
    await page.getByRole("link", { name: "All conversations" }).click();
    await rows(page).first().waitFor();
    await expect(rows(page).first().locator(".badge.new").count()).resolves.toBe(0);
  } finally {
    await context.close();
  }
}, 30_000);

test("someone writes from the browser; an agent's answer comes in by itself, keeping what is typed; closed and opened again", async () => {
  const { context, page } = await signedIn(bea.token, `#/w/team?tab=conversations&conversation=${id}`);
  try {
    const messages = page.locator(".conv-messages > li");
    await messages.first().waitFor();
    await expect(page.locator(".conv-send .cli-line").innerText()).resolves.toBe(`In the terminal: fontego conversations send team ${id} "TEXT"`);
    await page.locator("#conv-text").fill("Use the new prices from **Monday**.");
    await page.getByRole("button", { name: "Send" }).click();
    const mine = messages.filter({ hasText: "Use the new prices from Monday." });
    await mine.waitFor();
    await expect(mine.locator(".conv-entry-head strong").innerText()).resolves.toBe("Bea Marín");
    await expect(mine.locator(".conv-via").innerText()).resolves.toBe("on web");
    await expect(page.locator("#conv-text").inputValue()).resolves.toBe("");

    // Something half typed stays while an agent's message comes in
    await page.locator("#conv-text").fill("And copy Rita");
    expect((await anaAgent("POST", `${base}/${id}/messages`, { text: "Prices updated in menu.md." })).status).toBe(201);
    const answer = messages.filter({ hasText: "Prices updated in menu.md." });
    await answer.waitFor();
    await expect(answer.getAttribute("class")).resolves.toContain("unread");
    await expect(page.locator("#conv-text").inputValue()).resolves.toBe("And copy Rita");
    // Each message once, in order
    const seqs = await messages.evaluateAll((els) => els.map((e) => Number(e.getAttribute("data-seq"))));
    expect(seqs).toEqual([1, 2, 3, 4]);
    // Not hers: no delete
    await expect(page.getByRole("button", { name: "Delete" }).count()).resolves.toBe(0);

    // Its agent closes it while the box is empty: the box gives way to who closed it
    await page.locator("#conv-text").fill("");
    await anaAgent("PUT", `${base}/${id}/closed`);
    await page.locator(".conv-no-box", { hasText: "Closed by Ana Ruiz" }).waitFor();
    await expect(page.locator("#conv-text").count()).resolves.toBe(0);
    await expect(page.locator(".conversation-view > .commit-meta .badge").innerText()).resolves.toBe("Closed");
    await expect(page.locator(".conversation-view > .actions .cli-line").innerText()).resolves.toBe(`In the terminal: fontego conversations reopen team ${id}`);
    await page.getByRole("button", { name: "Open again" }).click();
    await page.locator("#conv-text").waitFor();
    expect((await server.call(bea.token, "GET", `${base}/${id}`)).data.status).toBe("open");
  } finally {
    await context.close();
  }
}, 30_000);

test("the list comes up to date by itself; someone opens one from the browser and deletes it", async () => {
  const { context, page } = await signedIn(ana.token, "#/w/team?tab=conversations");
  try {
    await rows(page).first().waitFor();
    await server.call(bea.token, "POST", base, { title: "Green menu", text: "Shall we try it in June?" });
    const row = page.locator(".conversations > li.fresh", { hasText: "Green menu" });
    await row.waitFor();
    await expect(row.locator(".badge.new").innerText()).resolves.toBe("1 new");

    await page.getByRole("button", { name: "New conversation" }).click();
    await page.locator("#conv-title").fill("Kitchen hours");
    await page.locator("#conv-first").fill("Who opens on Sundays?");
    await expect(page.locator(".conv-start .cli-line").innerText()).resolves.toBe('In the terminal: fontego conversations start team "TITLE" --message "TEXT"');
    await page.getByRole("button", { name: "Open it" }).click();
    await page.locator(".conv-heading", { hasText: "Kitchen hours" }).waitFor();
    await page.locator(".conv-messages > li", { hasText: "Who opens on Sundays?" }).waitFor();
    const opened = (await server.call(ana.token, "GET", "/v1/conversations?workspace=team&search=kitchen")).data.conversations[0];
    expect(opened).toMatchObject({ title: "Kitchen hours", startedBy: { user: { id: ana.id }, agent: null, via: "web" } });

    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("button", { name: "Delete it" }).click();
    await page.locator(".notice.ok", { hasText: "The conversation is deleted." }).waitFor();
    await expect(page.locator(".conversations > li", { hasText: "Kitchen hours" }).count()).resolves.toBe(0);
    expect((await server.call(ana.token, "GET", `${base}/${opened.id}`)).status).toBe(404);
  } finally {
    await context.close();
  }
}, 30_000);

test("the server's switch: off, the tab says so and nothing new can be opened; on again, it goes on", async () => {
  const { context, page } = await signedIn(ana.token, "#/w/team?tab=conversations");
  try {
    await rows(page).first().waitFor();
    // Out of beta: the tab carries no mark
    await expect(page.locator(".tab", { hasText: "Conversations" }).locator(".beta-mark").count()).resolves.toBe(0);
    expect((await server.call(server.adminToken, "PUT", "/v1/admin/settings/conversations.enabled", { value: false })).status).toBe(200);
    await page.locator(".tab", { hasText: "Activity" }).click();
    await page.locator(".tab", { hasText: "Conversations" }).click();
    await page.locator(".conv-switch", { hasText: "This server has conversations off now" }).waitFor();
    const refused = await server.call(ana.token, "POST", base, { title: "While off" });
    expect(refused.data.error.code).toBe("conversations_off");
  } finally {
    await server.call(server.adminToken, "PUT", "/v1/admin/settings/conversations.enabled", { value: true });
    await context.close();
  }
}, 30_000);

test("a server admin finds the switch in Admin › Settings, under Conversations, on by default", async () => {
  const { context, page } = await signedIn(server.adminToken, "#/admin/settings");
  try {
    const section = page.locator(".admin-section", { hasText: "Where agents on different machines talk to each other" });
    await section.locator("#setting-conversations-enabled").waitFor();
    await expect(section.locator("#setting-conversations-enabled").inputValue()).resolves.toBe("true");
    // Kept until someone deletes them: 0, which the form takes as it is
    await expect(section.locator("#setting-conversations-keepDays").inputValue()).resolves.toBe("0");
    await section.locator("#setting-conversations-enabled").selectOption("false");
    await section.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Saved conversations.enabled." }).waitFor();
    expect(server.ctx.settings.get("conversations.enabled")).toBe(false);
  } finally {
    await server.call(server.adminToken, "DELETE", "/v1/admin/settings/conversations.enabled");
    await context.close();
  }
}, 30_000);
