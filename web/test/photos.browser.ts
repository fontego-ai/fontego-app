// People's photos in a real browser (headless Chromium): choosing one in Your account shows the square that will be
// kept, and only Save photo sends it, already squared and without what the file carried; it then shows wherever the
// silhouette was (People, a person's page, Access, the activity, Here now), never beside an agent's change; removing
// it brings the silhouette back; a server admin removes someone's on their page. Files go in through the input itself,
// never a file chooser, and nothing asks in a dialog.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";
import { asText, bands, BLUE, GREEN, jpeg, jpegWithExtras, near, pixels, RED } from "../../server/test/photo-fixtures.ts";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number };
let bo: { token: string; id: number };

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  ana = server.person("ana@example.org", "Ana Ruiz");
  bo = server.person("bo@example.org", "Bo Lind");
  expect((await server.call(server.adminToken, "POST", "/v1/workspaces", { slug: "notes", name: "Notes" })).status).toBe(201);
  for (const [who, role] of [
    ["ana@example.org", "editor"],
    ["bo@example.org", "reader"],
  ]) {
    expect((await server.call(server.adminToken, "PUT", `/v1/workspaces/notes/members/${who}`, { role })).status).toBe(200);
  }
}, 20_000);

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

async function open(token: string, at = "#/"): Promise<Page> {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on("dialog", (d) => {
    throw new Error(`a dialog opened: ${d.message()}`);
  });
  page.on("filechooser", () => {
    throw new Error("a file chooser opened");
  });
  const code = await server.call(token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { level: 1, name: "Workspaces", exact: true }).waitFor();
  if (at !== "#/") await page.goto(`${server.url}/${at}`);
  return page;
}

/** What `read` gives once it gives `want`, or what it last gave after a few seconds */
async function until<T>(read: () => Promise<T>, want: T): Promise<T> {
  let got = await read();
  for (let i = 0; i < 50 && got !== want; i++) {
    await Bun.sleep(100);
    got = await read();
  }
  return got;
}

/** Whether a person's place shows their photo (loaded, as the server keeps it) or the silhouette */
async function shows(avatar: ReturnType<Page["locator"]>): Promise<"photo" | "silhouette" | "nothing"> {
  await avatar.waitFor();
  if (await avatar.locator("svg").count()) return "silhouette";
  const width = await until(() => avatar.locator("img").evaluate((i) => ((i as unknown as { complete: boolean }).complete ? (i as unknown as { naturalWidth: number }).naturalWidth : 0)), 256);
  return width === 256 ? "photo" : "nothing";
}

/** A person's photo in the API's own words */
const photoUrlOf = async (id: number) => (await server.call(server.adminToken, "GET", `/v1/people/${id}`)).data.photoUrl as string | null;

test("Your account: choose, see the square, save; then it is everywhere the silhouette was", async () => {
  const page = await open(ana.token, "#/account");
  try {
    await page.getByRole("heading", { level: 1, name: "Your account" }).waitFor();
    await page.getByText("fontego account set --name NAME --photo FILE").waitFor();
    expect(await shows(page.locator(".photo-pick .avatar"))).toBe("silhouette");

    // A phone photo lying on its side, with where it was taken inside: blue on the left, turned a quarter clockwise
    const photo = jpegWithExtras(await jpeg(bands(600, 400, [BLUE, RED])), 6);
    await page.locator("#acc-photo").setInputFiles({ name: "IMG_0001.jpg", mimeType: "image/jpeg", buffer: Buffer.from(photo) });
    // It starts as the square in the middle, ready to be moved
    await page.getByText("Drag the photo to choose what is kept").waitFor();
    await page.getByRole("group", { name: "The square of your photo that is kept" }).locator("canvas").waitFor();
    expect(await photoUrlOf(ana.id)).toBeNull(); // nothing sent yet

    // Cancel goes back; choosing again shows it again
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(await shows(page.locator(".photo-pick .avatar"))).toBe("silhouette");
    await page.locator("#acc-photo").setInputFiles({ name: "IMG_0001.jpg", mimeType: "image/jpeg", buffer: Buffer.from(photo) });

    // What is sent: the square, upright, drawn by the browser; nothing of the file's insides
    const sent = page.waitForRequest((r) => r.method() === "PATCH" && r.url().endsWith("/v1/me"));
    await page.getByRole("button", { name: "Save photo" }).click();
    const body = JSON.parse((await sent).postData() ?? "{}");
    const uploaded = Buffer.from(body.photo, "base64");
    expect(asText(uploaded)).not.toContain("TestPhone");
    const square = await pixels(uploaded);
    expect([square.width, square.height]).toEqual([512, 512]);
    expect(near(square.at(256, 20), BLUE)).toBe(true);
    expect(near(square.at(256, 490), RED)).toBe(true);
    await page.getByText("Your photo is saved. People see it beside your name.").waitFor();
    expect(await shows(page.locator(".photo-pick .avatar"))).toBe("photo");
    const url = await photoUrlOf(ana.id);
    expect(url).toMatch(new RegExp(`^/v1/people/${ana.id}/photo\\?v=`));
    await page.getByRole("button", { name: "Remove" }).waitFor();

    // In People, and on her page
    await page.goto(`${server.url}/#/people`);
    const row = (email: string) => page.locator("tr", { hasText: email }).locator(".avatar");
    expect(await shows(row("ana@example.org"))).toBe("photo");
    expect(await shows(row("bo@example.org"))).toBe("silhouette");
    await page.goto(`${server.url}/#/people/${ana.id}`);
    expect(await shows(page.locator(".person-head .avatar.lg"))).toBe("photo");
  } finally {
    await page.close();
  }
}, 20_000);

test("Access, the activity and Here now show it; an agent's change keeps its mark, not its person's photo", async () => {
  const write = (path: string, agent?: string) =>
    fetch(`${server.url}/v1/workspaces/notes/files/${path}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${ana.token}`, "content-type": "application/json", ...(agent ? { "fontego-agent": agent } : {}) },
      body: JSON.stringify({ content: `${path}\n` }),
    });
  expect((await write("by-ana.md")).status).toBe(201);
  expect((await write("by-agent.md", "claude-code")).status).toBe(201);
  const page = await open(bo.token, "#/w/notes?tab=access");
  try {
    const member = page.locator("li", { hasText: "Ana Ruiz" }).locator(".avatar");
    await member.waitFor();
    expect(await shows(member)).toBe("photo");
    // Ana and her agent wrote a moment ago: both are here, only Ana with her photo
    await page.goto(`${server.url}/#/w/notes`);
    const here = page.locator(".blk-here .person-cell");
    expect(await until(() => here.count(), 2)).toBe(2);
    expect(await shows(here.filter({ hasText: "Ana's agent" }).locator(".avatar"))).toBe("silhouette");
    expect(await shows(here.filter({ hasNotText: "Ana's agent" }).locator(".avatar"))).toBe("photo");
    await page.goto(`${server.url}/#/activity`);
    const change = (message: string) => page.locator(".commits li", { hasText: message }).locator(".avatar");
    await change("Write by-ana.md").waitFor();
    expect(await shows(change("Write by-ana.md"))).toBe("photo");
    expect(await shows(change("Write by-agent.md"))).toBe("silhouette");
  } finally {
    await page.close();
  }
}, 20_000);

test("removing it brings back the silhouette; a picture the browser can't read, or too big, says so and sends nothing", async () => {
  const page = await open(ana.token, "#/account");
  try {
    await page.locator("#acc-photo").setInputFiles({ name: "notes.png", mimeType: "image/png", buffer: Buffer.from("not a picture at all") });
    await page.getByText("This browser can’t read that image. Choose a PNG, JPEG or WebP.").waitFor();
    await page.locator("#acc-photo").setInputFiles({ name: "huge.jpg", mimeType: "image/jpeg", buffer: Buffer.alloc(20 * 1024 * 1024 + 1) });
    await page.getByText("That photo is 20 MB; choose one of up to 20 MB.").waitFor();
    expect(await photoUrlOf(ana.id)).not.toBeNull();

    await page.getByRole("button", { name: "Remove" }).click();
    await page.getByText("Your photo is removed: the empty silhouette shows in its place.").waitFor();
    expect(await shows(page.locator(".photo-pick .avatar"))).toBe("silhouette");
    expect(await photoUrlOf(ana.id)).toBeNull();
    await page.getByText("Choose a photo").waitFor();
  } finally {
    await page.close();
  }
}, 20_000);

test("a server admin removes someone's photo on their page; there is no way to put one", async () => {
  expect((await server.call(bo.token, "PATCH", "/v1/me", { photo: Buffer.from(bands(64, 64, [RED])).toString("base64") })).status).toBe(200);
  const page = await open(server.adminToken, `#/people/${bo.id}`);
  try {
    expect(await shows(page.locator(".person-head .avatar.lg"))).toBe("photo");
    await page.getByRole("button", { name: "Remove photo" }).click();
    await page.getByText("bo@example.org's photo is removed. Only they can put one again.").waitFor();
    expect(await shows(page.locator(".person-head .avatar.lg"))).toBe("silhouette");
    expect(await page.getByRole("button", { name: "Remove photo" }).count()).toBe(0);
    expect(await photoUrlOf(bo.id)).toBeNull();
  } finally {
    await page.close();
  }
}, 20_000);

test("the form's Save keeps a photo chosen and not saved yet, with the name", async () => {
  const page = await open(ana.token, "#/account");
  try {
    expect(await photoUrlOf(ana.id)).toBeNull();
    await page.locator("#acc-photo").setInputFiles({ name: "me.png", mimeType: "image/png", buffer: Buffer.from(bands(300, 200, [GREEN])) });
    await page.locator(".crop-frame canvas").waitFor();
    await page.locator("#acc-name").fill("Ana R.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByText("Saved.", { exact: true }).waitFor();
    expect(await shows(page.locator(".photo-pick .avatar"))).toBe("photo");
    expect(await photoUrlOf(ana.id)).toMatch(/\?v=/);
    expect(server.ctx.users.byId(ana.id)!.name).toBe("Ana R.");
  } finally {
    await page.close();
  }
}, 20_000);
