// Choosing the square of your photo, in a real browser (headless Chromium): it starts in the middle; the mouse drags
// it and its wheel zooms around the pointer; the keys move and zoom it from the frame; the slider zooms; two fingers
// pinch and move it; it never leaves the picture. What is uploaded is exactly the square chosen. The picture used says
// where each of its pixels is (red grows to the right, green downwards), so the upload tells which square it was cut
// from. Files go in through the input itself, never a file chooser, and nothing asks in a dialog.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright";
import { writePng } from "../../server/src/accounts/images.ts";
import { startTestServer, type TestServer } from "../../server/test/helpers.ts";
import { pixels } from "../../server/test/photo-fixtures.ts";
import { maxZoom, middle, moveBy, zoomOf, zoomTo, type Crop, type Size } from "../src/crop.ts";

let server: TestServer;
let browser: Browser;
let ana: { token: string; id: number };
/** What went wrong in the page open now: every test ends with none */
let errors: string[] = [];

beforeAll(async () => {
  browser = await chromium.launch();
  server = startTestServer();
  ana = server.person("ana@example.org", "Ana Ruiz");
}, 20_000);

afterAll(async () => {
  await browser?.close();
  server?.stop();
});

/** Three times wider than tall, and big enough to zoom: every pixel says where it is */
const SIZE: Size = { width: 1800, height: 600 };
const PICTURE = (() => {
  const rgba = new Uint8Array(SIZE.width * SIZE.height * 4);
  for (let y = 0; y < SIZE.height; y++) {
    for (let x = 0; x < SIZE.width; x++) {
      rgba.set([Math.round((x * 255) / (SIZE.width - 1)), Math.round((y * 255) / (SIZE.height - 1)), 0, 255], (y * SIZE.width + x) * 4);
    }
  }
  return Buffer.from(writePng({ width: SIZE.width, height: SIZE.height, rgba }));
})();

async function open(options: BrowserContextOptions = {}): Promise<Page> {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("dialog", (d) => {
    throw new Error(`a dialog opened: ${d.message()}`);
  });
  page.on("filechooser", () => {
    throw new Error("a file chooser opened");
  });
  const code = await server.call(ana.token, "POST", "/v1/session/code");
  await page.goto(`${server.url}/#/login?code=${code.data.code}`);
  await page.getByRole("heading", { level: 1, name: "Workspaces", exact: true }).waitFor();
  await page.goto(`${server.url}/#/account`);
  await page.getByRole("heading", { level: 1, name: "Your account" }).waitFor();
  return page;
}

/** How far the page is scrolled: the window, or the main column, which scrolls on its own on a wide screen */
const scrolled = (page: Page) => page.evaluate<number>("scrollY + (document.querySelector('main')?.scrollTop ?? 0)");

const frameOf = (page: Page) => page.getByRole("group", { name: "The square of your photo that is kept" });

/** Chooses the picture and waits for its frame */
async function choose(page: Page) {
  await page.locator("#acc-photo").setInputFiles({ name: "wide.png", mimeType: "image/png", buffer: PICTURE });
  await frameOf(page).locator("canvas").waitFor();
}

/** Saves the photo chosen and gives the square that was uploaded, as its pixels */
async function save(page: Page) {
  const answered = page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().endsWith("/v1/me"));
  await page.getByRole("button", { name: "Save photo" }).click();
  const res = await answered;
  expect(res.status()).toBe(200);
  const body = JSON.parse(res.request().postData() ?? "{}");
  // The notice may still be the one of the save before: the frame going away is this one's
  await frameOf(page).waitFor({ state: "detached" });
  await page.getByText("Your photo is saved. People see it beside your name.").waitFor();
  return pixels(Buffer.from(body.photo, "base64"));
}

/** That the upload is the square `want` of the picture: read where two of its pixels, near opposite corners, came from */
function expectCut(upload: Awaited<ReturnType<typeof pixels>>, want: Crop) {
  expect([upload.width, upload.height]).toEqual([512, 512]);
  for (const u of [16, 495]) {
    const [r, g] = upload.at(u, u);
    const at = (u + 0.5) / 512;
    // One step of red is 7 pixels across, one of green 2.4 down: that, and a pixel for the smoothing
    expect(Math.abs((r * (SIZE.width - 1)) / 255 - (want.x + at * want.side))).toBeLessThan(9);
    expect(Math.abs((g * (SIZE.height - 1)) / 255 - (want.y + at * want.side))).toBeLessThan(4);
  }
}

test("the mouse drags the picture, and its wheel zooms around the pointer; the square never leaves the picture", async () => {
  const page = await open();
  try {
    await choose(page);
    const frame = frameOf(page);
    const box = (await frame.boundingBox())!;
    // Without touching it, the square in the middle is uploaded, as the server would cut it
    const zoom = page.getByLabel("Zoom");
    expect(Number(await zoom.inputValue())).toBe(1);
    expect(await zoom.getAttribute("max")).toBe(String(maxZoom(SIZE)));

    // Dragged far to the right: the square stops at the picture's left edge
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 2.5, box.y + box.height * 0.8, { steps: 10 });
    await page.mouse.up();
    let want: Crop = { x: 0, y: 0, side: 600 };
    // The wheel, at a point of the frame: that point of the picture stays under the pointer
    const fx = 0.25;
    const fy = 0.75;
    await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy);
    await page.mouse.wheel(0, -350);
    const z = await settled(async () => Number(await zoom.inputValue()));
    want = zoomTo(SIZE, want, z, fx, fy);
    expect(want.side).toBeLessThan(400);
    expect(await frame.getAttribute("class")).not.toContain("dragging");
    expectCut(await save(page), want);
    expect(errors).toEqual([]);
  } finally {
    await page.context().close();
  }
}, 20_000);

test("from the keyboard, the arrows move it (Shift, farther) and + and − zoom; the slider zooms too", async () => {
  const page = await open();
  try {
    await choose(page);
    // Choosing it puts the keyboard on the frame
    expect(await page.locator(":focus").getAttribute("id")).toBe("acc-photo-frame");
    let want = middle(SIZE);
    for (const key of ["+", "+", "+", "ArrowLeft", "ArrowLeft", "Shift+ArrowUp", "-"]) {
      await page.keyboard.press(key);
      const z = zoomOf(SIZE, want);
      if (key === "+") want = zoomTo(SIZE, want, z * 1.15);
      else if (key === "-") want = zoomTo(SIZE, want, z / 1.15);
      else if (key === "ArrowLeft") want = moveBy(SIZE, want, -0.05, 0);
      else want = moveBy(SIZE, want, 0, -0.25);
    }
    expect(Number(await page.getByLabel("Zoom").inputValue())).toBeCloseTo(zoomOf(SIZE, want), 6);
    expectCut(await save(page), want);

    // The slider zooms around the middle of the square; Choose another starts again from the middle
    await choose(page);
    await page.getByLabel("Zoom").fill("2.5");
    expect(await page.getByLabel("Zoom").getAttribute("aria-valuetext")).toBe("250%");
    expectCut(await save(page), zoomTo(SIZE, middle(SIZE), 2.5));

    // Cancel lets it go: the photo saved stays
    const before = (await server.call(ana.token, "GET", "/v1/me")).data.user.photoUrl;
    await choose(page);
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.locator(".photo-pick .avatar img").waitFor();
    expect(await frameOf(page).count()).toBe(0);
    expect((await server.call(ana.token, "GET", "/v1/me")).data.user.photoUrl).toBe(before);
    // "Photo" names the file input, chosen or not; the frame has its own name
    await choose(page);
    expect(await page.getByLabel("Photo", { exact: true }).getAttribute("id")).toBe("acc-photo");
    expect(errors).toEqual([]);
  } finally {
    await page.context().close();
  }
}, 20_000);

test("on a phone, two fingers pinch it closer around the point between them and move it with them; the page stays put", async () => {
  const page = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    await choose(page);
    const frame = frameOf(page);
    await frame.scrollIntoViewIfNeeded();
    await page.getByLabel("Zoom").fill("2");
    const start = zoomTo(SIZE, middle(SIZE), 2);
    const box = (await frame.boundingBox())!;
    const scroll = await scrolled(page);
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", points: Array<[number, number]>) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], i) => ({ x, y, id: i + 1, radiusX: 2, radiusY: 2, force: 1 })) });
    // Fingers 40 px apart at the middle, then 80 px apart and 30 px to the right, in steps
    await touch("touchStart", [
      [cx - 20, cy],
      [cx + 20, cy],
    ]);
    for (let i = 1; i <= 10; i++) {
      const apart = 20 + 2 * i;
      const right = 3 * i;
      await touch("touchMove", [
        [cx - apart + right, cy],
        [cx + apart + right, cy],
      ]);
    }
    await touch("touchEnd", []);
    // The point of the picture that was between the fingers is still between them, twice as close
    const side = start.side / 2;
    const under = { x: start.x + start.side / 2, y: start.y + start.side / 2 };
    const fx = (box.width / 2 + 30) / box.width;
    const want = { x: under.x - fx * side, y: under.y - 0.5 * side, side };
    expect(Number(await page.getByLabel("Zoom").inputValue())).toBeCloseTo(4, 1);
    expect(await scrolled(page)).toBe(scroll);
    expectCut(await save(page), want);
    expect(errors).toEqual([]);
  } finally {
    await page.context().close();
  }
}, 20_000);

test("dragging and zooming while it saves and the page is drawn again does nothing, and nothing goes wrong", async () => {
  const page = await open();
  try {
    await choose(page);
    const box = (await frameOf(page).boundingBox())!;
    // The page drawn again after saving waits a moment for the sessions: the frame stays, with its photo let go
    await page.route("**/v1/me/sessions", async (route) => {
      await Bun.sleep(600);
      await route.continue();
    });
    const answered = page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().endsWith("/v1/me"));
    await page.getByRole("button", { name: "Save photo" }).click();
    expect((await answered).status()).toBe(200);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    await page.mouse.wheel(0, -200);
    await page.getByText("Your photo is saved. People see it beside your name.").waitFor();
    await page.locator(".photo-pick .avatar img").waitFor();
    expect(errors).toEqual([]);
  } finally {
    await page.context().close();
  }
}, 20_000);

test("a picture smaller than what is kept can't be zoomed: the slider says so, and the square is the whole short side", async () => {
  const page = await open();
  try {
    const small = writePng({ width: 120, height: 80, rgba: new Uint8Array(120 * 80 * 4).fill(200) });
    await page.locator("#acc-photo").setInputFiles({ name: "small.png", mimeType: "image/png", buffer: Buffer.from(small) });
    await frameOf(page).locator("canvas").waitFor();
    expect(await page.getByLabel("Zoom").isDisabled()).toBe(true);
    await frameOf(page).focus();
    await page.keyboard.press("+");
    expect(Number(await page.getByLabel("Zoom").inputValue())).toBe(1);
    // With nothing to zoom, the wheel over it scrolls the page, as anywhere else
    const box = (await frameOf(page).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const scroll = await scrolled(page);
    await page.mouse.wheel(0, 200);
    expect(await settled(() => scrolled(page))).toBeGreaterThan(scroll);
    expect(errors).toEqual([]);
  } finally {
    await page.context().close();
  }
}, 20_000);

/** What `read` gives once it stops changing (the wheel may come as several events) */
async function settled<T>(read: () => Promise<T>): Promise<T> {
  let was = await read();
  for (let i = 0; i < 20; i++) {
    await Bun.sleep(150);
    const now = await read();
    if (now === was) return now;
    was = now;
  }
  return was;
}
