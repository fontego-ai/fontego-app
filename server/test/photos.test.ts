// People's photos: what comes in (PNG, JPEG or WebP, known by their bytes; never an SVG; within the limits), what is
// kept (the square in the middle, upright, 256 px, WebP, and nothing else the file carried), who sees it (a server
// admin, a member of each role, someone who shares nothing, the person, a disabled account) in every answer that
// names people, how it is served (cached for good by its version, out of the access log), and who may set or remove it.

import { Database } from "bun:sqlite";
import { PHOTO_LIMITS } from "@fontego/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openDatabase } from "../src/db/database.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { startTestServer, tempDir, type TestServer } from "./helpers.ts";
import {
  asText,
  bands,
  BLUE,
  GREEN,
  jpeg,
  jpegWithExtras,
  MARKERS,
  near,
  pixels,
  pngWithExtras,
  RED,
  webp,
  webpChunks,
  webpFlags,
  webpWithExtras,
} from "./photo-fixtures.ts";

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const side = PHOTO_LIMITS.side;

let s: TestServer;
let ana: { id: number; token: string };
let bo: { id: number; token: string };
let cy: { id: number; token: string };
let dee: { id: number; token: string };
let out: { id: number; token: string };

const setPhoto = (token: string, image: Uint8Array) => s.call(token, "PATCH", "/v1/me", { photo: b64(image) });

/** The photo as served: its bytes and headers */
async function photoOf(token: string, url: string, headers: Record<string, string> = {}) {
  const res = await fetch(s.url + url, { headers: { authorization: `Bearer ${token}`, ...headers } });
  return { res, status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
}

/** What is kept of an image: set it as Ana's photo and read it back */
async function kept(image: Uint8Array): Promise<Uint8Array> {
  const r = await setPhoto(ana.token, image);
  expect(r.status).toBe(200);
  const got = await photoOf(ana.token, r.data.user.photoUrl);
  expect(got.status).toBe(200);
  return got.bytes;
}

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  bo = s.person("bo@example.org", "Bo");
  cy = s.person("cy@example.org", "Cy");
  dee = s.person("dee@example.org", "Dee");
  out = s.person("out@example.org", "Out");
  expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "notes" })).status).toBe(201);
  for (const [who, role] of [
    ["ana@example.org", "editor"],
    ["bo@example.org", "reader"],
    ["cy@example.org", "admin"],
    ["dee@example.org", "editor"],
  ]) {
    expect((await s.call(s.adminToken, "PUT", `/v1/workspaces/notes/members/${who}`, { role })).status).toBe(200);
  }
});
afterAll(() => s.stop());

describe("what is kept", () => {
  test("a JPEG from a phone: upright, the square in the middle, 256 px WebP, and nothing it carried inside", async () => {
    // Blue on the left, red on the right, with an EXIF orientation that turns it a quarter clockwise: upright, blue is
    // on top. Without turning it, the middle square would be half blue and half red, side by side.
    const photo = jpegWithExtras(await jpeg(bands(600, 400, [BLUE, RED])), 6);
    expect(asText(photo)).toContain("TestPhone");
    const k = await kept(photo);
    expect(webpChunks(k).every((c) => ["VP8 ", "VP8L", "VP8X", "ALPH"].includes(c))).toBe(true);
    expect(webpFlags(k) & (0x20 | 0x08 | 0x04)).toBe(0);
    for (const m of MARKERS) expect(asText(k)).not.toContain(m);
    const px = await pixels(k);
    expect([px.width, px.height]).toEqual([side, side]);
    expect(near(px.at(side / 2, 10), BLUE)).toBe(true);
    expect(near(px.at(side / 2, side - 10), RED)).toBe(true);
  });

  test("a PNG with text, EXIF and a colour profile, and a WebP with EXIF and XMP: only their pixels are kept", async () => {
    for (const photo of [pngWithExtras(bands(300, 300, [GREEN])), webpWithExtras(await webp(bands(300, 300, [GREEN])), 300, 300)]) {
      for (const m of ["secret-", "TestPhone"]) expect(asText(photo)).toContain(m);
      const k = await kept(photo);
      for (const m of MARKERS) expect(asText(k)).not.toContain(m);
      expect(webpFlags(k) & (0x20 | 0x08 | 0x04)).toBe(0);
      expect(near((await pixels(k)).at(5, 5), GREEN)).toBe(true);
    }
  });

  test("the square in the middle of a wide one, a tall one, a tiny one and a very long one, always 256 px", async () => {
    const wide = await pixels(await kept(bands(900, 300, [GREEN, BLUE, RED])));
    expect([wide.width, wide.height]).toEqual([side, side]);
    for (const [x, y] of [[3, 3], [side - 3, side - 3], [side / 2, side / 2]]) expect(near(wide.at(x!, y!), BLUE)).toBe(true);
    const tall = await pixels(await kept(await jpeg(bands(300, 900, [RED]))));
    expect([tall.width, tall.height]).toEqual([side, side]);
    const tiny = await pixels(await kept(bands(10, 10, [RED])));
    expect([tiny.width, tiny.height]).toEqual([side, side]);
    expect(near(tiny.at(side / 2, side / 2), RED)).toBe(true);
    const long = await pixels(await kept(bands(6000, 100, [GREEN, BLUE, RED])));
    expect([long.width, long.height]).toEqual([side, side]);
    expect(near(long.at(side / 2, side / 2), BLUE)).toBe(true);
  });

  test("a square is kept whole: the one the web chose, or one cropped before the CLI sends it", async () => {
    // Bands at the edges: a square cut from inside it would lose the green on the left or the red on the right
    for (const image of [bands(512, 512, [GREEN, BLUE, RED]), await jpeg(bands(1000, 1000, [GREEN, BLUE, RED])), bands(100, 100, [GREEN, BLUE, RED])]) {
      const k = await pixels(await kept(image));
      expect([k.width, k.height]).toEqual([side, side]);
      expect(near(k.at(4, side / 2), GREEN)).toBe(true);
      expect(near(k.at(side / 2, 4), BLUE)).toBe(true);
      expect(near(k.at(side - 5, side / 2), RED)).toBe(true);
    }
  });

  test("transparency stays", async () => {
    const k = await pixels(await kept(bands(200, 200, [[0, 0, 255, 128]])));
    expect(Math.abs(k.at(100, 100)[3] - 128)).toBeLessThan(8);
  });
});

describe("what is refused", () => {
  const refused = async (image: Uint8Array) => {
    const r = await setPhoto(ana.token, image);
    return { status: r.status, ...r.data.error };
  };

  test("anything but a PNG, a JPEG or a WebP, by its bytes; an SVG says it can carry code", async () => {
    const svg = await refused(new TextEncoder().encode('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
    expect(svg).toMatchObject({ status: 415, code: "unsupported_photo", message: expect.stringContaining("can carry code") });
    expect(svg.hint).toContain("JPEG or a PNG");
    // Bun reads GIF and BMP; a photo is never one.
    expect(await refused(new TextEncoder().encode("GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;"))).toMatchObject({
      status: 415,
      message: "That is a GIF, not a PNG, JPEG or WebP image.",
    });
    expect(await refused(new Uint8Array([0, 0, 0, 24, ...new TextEncoder().encode("ftypheic"), 0, 0, 0, 0]))).toMatchObject({ status: 415, message: expect.stringContaining("HEIC") });
    expect(await refused(new TextEncoder().encode("hello, not a picture"))).toMatchObject({ status: 415, message: "That isn't a PNG, JPEG or WebP image." });
    // An animated WebP is a WebP, not a damaged one: it says what to do
    const still = webpWithExtras(await webp(bands(20, 20, [RED])), 20, 20);
    const animated = still.slice();
    animated[20] = 0x02;
    expect(await refused(animated)).toMatchObject({ status: 415, message: "That is an animated WebP; a photo is one picture.", hint: expect.stringContaining("one frame") });
  });

  test("a damaged one, one that says it is too big without being decoded, and one past the bytes", async () => {
    const png = bands(20, 20, [RED]);
    expect(await refused(png.subarray(0, 40))).toMatchObject({ status: 422, code: "invalid_photo" });
    // A header that says 100,000 × 100,000: refused on the header, before any pixel
    const huge = png.slice();
    new DataView(huge.buffer).setUint32(16, 100_000);
    new DataView(huge.buffer).setUint32(20, 100_000);
    const started = performance.now();
    expect(await refused(huge)).toMatchObject({ status: 413, code: "photo_too_large", message: expect.stringContaining("megapixels") });
    expect(performance.now() - started).toBeLessThan(1000);
    const big = new Uint8Array(PHOTO_LIMITS.maxBytes + 1);
    big.set(png);
    expect(await refused(big)).toMatchObject({ status: 413, code: "photo_too_large", message: "The photo is 20 MB; at most 20 MB." });
  });

  test("what isn't base64, or nothing to change; nothing changes when the photo is refused", async () => {
    expect((await s.call(ana.token, "PATCH", "/v1/me", { photo: "not base64!" })).status).toBe(400);
    expect((await s.call(ana.token, "PATCH", "/v1/me", { photo: "" })).status).toBe(400);
    const empty = await s.call(ana.token, "PATCH", "/v1/me", {});
    expect(empty.data.error.message).toContain("--photo FILE");
    const before = (await s.call(ana.token, "GET", "/v1/me")).data.user;
    const r = await s.call(ana.token, "PATCH", "/v1/me", { name: "Ana New", photo: b64(new TextEncoder().encode("<svg/>")) });
    expect(r.status).toBe(415);
    expect((await s.call(ana.token, "GET", "/v1/me")).data.user).toEqual(before);
  });
});

describe("who sees it, and where", () => {
  let url: string;
  beforeAll(async () => {
    const r = await setPhoto(ana.token, await jpeg(bands(400, 300, [GREEN])));
    url = r.data.user.photoUrl;
    expect(url).toMatch(new RegExp(`^/v1/people/${ana.id}/photo\\?v=[0-9a-f]{16}$`));
    // Dee wrote something with a photo, then was disabled
    expect((await setPhoto(dee.token, bands(50, 50, [RED]))).status).toBe(200);
    expect((await s.call(dee.token, "PUT", "/v1/workspaces/notes/files/dee.md", { content: "dee\n" })).status).toBe(201);
    expect((await s.call(ana.token, "PUT", "/v1/workspaces/notes/files/ana.md", { content: "ana\n" })).status).toBe(201);
    expect((await s.call(s.adminToken, "POST", "/v1/admin/users/dee@example.org/disable")).status).toBe(200);
  });

  test("an account that isn't disabled: everyone signed in, by id or by email; nobody without a session", async () => {
    for (const token of [s.adminToken, ana.token, bo.token, cy.token, out.token]) expect((await photoOf(token, url)).status).toBe(200);
    expect((await photoOf(out.token, `/v1/people/ana@example.org/photo`)).status).toBe(200);
    expect((await fetch(s.url + url)).status).toBe(401);
  });

  test("a disabled one: only a server admin; for anyone else it doesn't exist, as in People", async () => {
    const deeUrl = `/v1/people/${dee.id}/photo`;
    expect((await photoOf(s.adminToken, deeUrl)).status).toBe(200);
    const hidden = await photoOf(bo.token, deeUrl);
    const nobody = await photoOf(bo.token, "/v1/people/999/photo");
    expect([hidden.status, nobody.status]).toEqual([404, 404]);
    expect(JSON.parse(asText(hidden.bytes)).error.message).toBe(`No one with the email or id "${dee.id}" here.`);
    const none = await s.call(bo.token, "GET", `/v1/people/${bo.id}/photo`);
    expect(none.status).toBe(404);
    expect(none.data.error.message).toBe("Bo has no photo.");
  });

  test("every answer that names people says where the photo is, when the caller can see it", async () => {
    const me = await s.call(ana.token, "GET", "/v1/me");
    expect(me.data.user.photoUrl).toBe(url);
    const inPeople = async (token: string) => Object.fromEntries((await s.call(token, "GET", "/v1/people")).data.people.map((p: any) => [p.email, p.photoUrl]));
    expect(await inPeople(out.token)).toEqual({ "admin@example.org": null, "ana@example.org": url, "bo@example.org": null, "cy@example.org": null, "out@example.org": null });
    // A server admin sees the disabled account, photo and all
    expect((await inPeople(s.adminToken))["dee@example.org"]).toMatch(/^\/v1\/people\/\d+\/photo\?v=/);
    expect((await s.call(s.adminToken, "GET", `/v1/people/${dee.id}`)).data.photoUrl).toMatch(/\?v=/);
    expect((await s.call(s.adminToken, "GET", "/v1/admin/users")).data.users.find((u: any) => u.email === "dee@example.org").photoUrl).toMatch(/\?v=/);
    expect((await s.call(bo.token, "GET", `/v1/people/${ana.id}`)).data.photoUrl).toBe(url);
    // What every reader of the workspace sees alike: no photo for the disabled account, whoever asks
    for (const token of [s.adminToken, bo.token]) {
      const members = Object.fromEntries((await s.call(token, "GET", "/v1/workspaces/notes/members")).data.members.map((m: any) => [m.email, m.photoUrl]));
      expect(members["ana@example.org"]).toBe(url);
      expect(members["dee@example.org"]).toBeNull();
      const changes = (await s.call(token, "GET", "/v1/activity?workspace=notes")).data.commits;
      expect(changes.find((c: any) => c.message.startsWith("Write ana.md")).by.user.photoUrl).toBe(url);
      expect(changes.find((c: any) => c.message.startsWith("Write dee.md")).by.user.photoUrl).toBeNull();
      const history = (await s.call(token, "GET", "/v1/workspaces/notes/history")).data.commits;
      expect(history.find((c: any) => c.message.startsWith("Write ana.md")).by.user.photoUrl).toBe(url);
    }
    // Who is here: Ana wrote a moment ago
    const here = (await s.call(bo.token, "GET", "/v1/presence?workspace=notes")).data.here;
    expect(here.find((e: any) => e.user.id === ana.id).user.photoUrl).toBe(url);
  });

  test("its version keeps it for good; without it, or with an old one, it is asked again", async () => {
    const got = await photoOf(bo.token, url);
    const version = url.split("v=")[1]!;
    expect(got.res.headers.get("content-type")).toBe("image/webp");
    expect(got.res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(got.res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(got.res.headers.get("content-security-policy")).toContain("sandbox");
    expect(got.res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(got.res.headers.get("etag")).toBe(`"${version}"`);
    expect(got.res.headers.get("x-photo-version")).toBe(version);
    for (const other of [`/v1/people/${ana.id}/photo`, `/v1/people/${ana.id}/photo?v=0123456789abcdef`]) {
      const r = await photoOf(bo.token, other);
      expect(r.res.headers.get("cache-control")).toBe("private, no-cache");
      expect(r.bytes).toEqual(got.bytes);
    }
    const again = await photoOf(bo.token, `/v1/people/${ana.id}/photo`, { "if-none-match": `W/"x", "${version}"` });
    expect(again.status).toBe(304);
    expect(again.bytes.length).toBe(0);
    expect((await s.call(bo.token, "GET", `/v1/people/${ana.id}/photo?v=NOT-HEX`)).status).toBe(400);
  });

  test("a page of faces writes nothing in the access log", async () => {
    const rows = () => (s.ctx.db.query("SELECT COUNT(*) AS n FROM access_log").get() as { n: number }).n;
    const before = rows();
    for (let i = 0; i < 5; i++) expect((await photoOf(bo.token, url)).status).toBe(200);
    expect(rows()).toBe(before);
  });

  test("the same photo again has the same address; a new one, another", async () => {
    const same = await setPhoto(ana.token, await jpeg(bands(400, 300, [GREEN])));
    expect(same.data.user.photoUrl).toBe(url);
    const other = await setPhoto(ana.token, bands(300, 300, [BLUE]));
    expect(other.data.user.photoUrl).not.toBe(url);
    expect((await photoOf(bo.token, url)).res.headers.get("cache-control")).toBe("private, no-cache");
    url = other.data.user.photoUrl;
  });
});

describe("who sets it and who removes it", () => {
  test("each person sets and removes their own, with their name or alone", async () => {
    const r = await s.call(bo.token, "PATCH", "/v1/me", { name: "Bo B", photo: b64(bands(64, 64, [RED])) });
    expect(r.status).toBe(200);
    const first = r.data.user.photoUrl as string;
    expect([r.data.user.name, first]).toEqual(["Bo B", expect.stringMatching(/\?v=/)]);
    const gone = await s.call(bo.token, "PATCH", "/v1/me", { photo: null });
    expect(gone.data.user.photoUrl).toBeNull();
    expect((await photoOf(bo.token, first)).status).toBe(404);
    expect(s.ctx.db.query("SELECT COUNT(*) AS n FROM photos WHERE user_id = ?").get(bo.id)).toEqual({ n: 0 });
    // Removing none is no trouble
    expect((await s.call(bo.token, "PATCH", "/v1/me", { photo: null })).status).toBe(200);
  });

  test("a server admin removes someone's photo, never puts one; nobody else touches another's", async () => {
    expect((await setPhoto(cy.token, bands(64, 64, [GREEN]))).status).toBe(200);
    const put = await s.call(s.adminToken, "PATCH", `/v1/admin/users/${cy.id}`, { photo: b64(bands(64, 64, [RED])) });
    expect(put.status).toBe(400);
    expect(put.data.error.message).toContain("a server admin can only remove a photo");
    expect((await s.call(ana.token, "PATCH", `/v1/admin/users/${cy.id}`, { photo: null })).status).toBe(403);
    const removed = await s.call(s.adminToken, "PATCH", `/v1/admin/users/cy@example.org`, { photo: null });
    expect(removed.status).toBe(200);
    expect(removed.data.user).toMatchObject({ email: "cy@example.org", photoUrl: null });
    expect((await s.call(cy.token, "GET", "/v1/me")).data.user.photoUrl).toBeNull();
  });

  test("deleting an account deletes its photo", async () => {
    const gone = s.person("gone@example.org", "Gone");
    expect((await setPhoto(gone.token, bands(64, 64, [RED]))).status).toBe(200);
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/users/gone@example.org", { confirm: true })).status).toBe(200);
    expect(s.ctx.db.query("SELECT COUNT(*) AS n FROM photos WHERE user_id = ?").get(gone.id)).toEqual({ n: 0 });
  });
});

describe("a database from before", () => {
  test("gains the photo column and table, with nobody's photo", () => {
    const path = join(tempDir(), "gate.db");
    const mine = MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE photos"));
    expect(mine).toBeGreaterThan(0);
    const old = new Database(path, { create: true });
    for (let v = 0; v < mine; v++) old.run(MIGRATIONS[v]!);
    old.run(`PRAGMA user_version = ${mine}`);
    old.run("INSERT INTO users (id, email, name, created_at) VALUES (1, 'ana@example.org', 'Ana', '2026-01-01T00:00:00.000Z')");
    old.close();
    const db = openDatabase(path);
    expect(db.query("SELECT email, photo FROM users").all()).toEqual([{ email: "ana@example.org", photo: null }]);
    expect(db.query("SELECT COUNT(*) AS n FROM photos").get()).toEqual({ n: 0 });
    db.close();
  });
});
