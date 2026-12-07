// Each person's preferences: the closed list, setting and resetting them, and pins that never tell anyone of a
// workspace they don't see.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MAX_PINNED } from "@fontego/core";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string; id: number }; // a member of some workspaces
let bo: { token: string; id: number };

const prefs = async (token: string) => (await s.call(token, "GET", "/v1/me/preferences")).data.preferences as any[];
const pinned = async (token: string) => (await s.call(token, "GET", "/v1/me/preferences/pinned")).data.value as string[];

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  bo = s.person("bo@example.org", "Bo");
  for (const slug of ["notes", "handbook", "secret", "old"]) await s.call(s.adminToken, "POST", "/v1/workspaces", { slug });
  for (const slug of ["notes", "handbook", "old"]) await s.call(s.adminToken, "PUT", `/v1/workspaces/${slug}/members/ana@example.org`, { role: "reader" });
});
afterAll(() => s.stop());

describe("the list", () => {
  test("every preference, with its default until the person sets it", async () => {
    expect(await prefs(ana.token)).toEqual([
      { key: "pinned", value: [], default: [], set: false, description: expect.any(String), display: "(none)", updatedAt: null },
      { key: "filesView", value: "grid", default: "grid", set: false, description: expect.any(String), display: "grid", updatedAt: null },
    ]);
  });

  test("a key that isn't in the list is 404, naming the ones there are", async () => {
    for (const [method, body] of [["GET", undefined], ["PUT", { value: "x" }], ["DELETE", undefined]] as const) {
      const r = await s.call(ana.token, method, "/v1/me/preferences/theme", body);
      expect([method, r.status]).toEqual([method, 404]);
      expect(r.data.error.hint).toContain("pinned, filesView");
    }
  });

  test("set, then back to the default; each person's own", async () => {
    const r = await s.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: "tree" });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ key: "filesView", value: "tree", set: true, display: "tree" });
    expect(Date.parse(r.data.updatedAt)).toBeGreaterThan(0);
    expect((await prefs(bo.token))[1]).toMatchObject({ value: "grid", set: false });
    // As the CLI sends it: text, with spaces
    expect((await s.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: " grid " })).data.value).toBe("grid");
    const back = await s.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
    expect(back.data).toMatchObject({ value: "grid", set: false, updatedAt: null });
  });

  test("an extension's view, by its name, whether this server has it or not (the web app shows the grid then)", async () => {
    const r = await s.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: "sourcecodemap.files" });
    expect([r.status, r.data.value]).toEqual([200, "sourcecodemap.files"]);
    await s.call(ana.token, "DELETE", "/v1/me/preferences/filesView");
  });

  test("a value that doesn't fit says what it takes", async () => {
    for (const value of ["list", ["grid"], "", "Map.files", "map.", "map.files.more", "-map.files"]) {
      const r = await s.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value });
      expect([r.status, r.data.error.code]).toEqual([400, "invalid_value"]);
      expect(r.data.error.message).toStartWith("filesView: is grid, tree or an extension's view (EXTENSION.VIEW)");
    }
    const r = await s.call(ana.token, "PUT", "/v1/me/preferences/filesView", { value: 3 });
    expect([r.status, r.data.error.code]).toEqual([400, "invalid_body"]);
  });

  test("without signing in, nothing", async () => {
    expect((await fetch(`${s.url}/v1/me/preferences`)).status).toBe(401);
  });

  test("a value stored by another version that no longer fits is left aside: the default applies", async () => {
    s.ctx.db.query("INSERT INTO preferences (user_id, key, value, updated_at) VALUES (?, 'filesView', '\"columns\"', '2026-01-01T00:00:00.000Z')").run(bo.id);
    s.ctx.db.query("INSERT INTO preferences (user_id, key, value, updated_at) VALUES (?, 'sidebarWidth', '300', '2026-01-01T00:00:00.000Z')").run(bo.id);
    const list = await prefs(bo.token);
    expect(list.map((p) => p.key)).toEqual(["pinned", "filesView"]);
    expect(list[1]).toMatchObject({ value: "grid", set: false });
    s.ctx.db.query("DELETE FROM preferences WHERE user_id = ?").run(bo.id);
  });
});

describe("pinned workspaces", () => {
  test("pin at the end, in order; pinning twice changes nothing", async () => {
    expect((await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/handbook")).data.value).toEqual(["handbook"]);
    expect((await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/notes")).data.value).toEqual(["handbook", "notes"]);
    expect((await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/handbook")).data).toMatchObject({ value: ["handbook", "notes"], display: "handbook, notes" });
  });

  test("the whole list in one go reorders it; from text too, and repeats go", async () => {
    expect((await s.call(ana.token, "PUT", "/v1/me/preferences/pinned", { value: ["notes", "handbook"] })).data.value).toEqual(["notes", "handbook"]);
    expect((await s.call(ana.token, "PUT", "/v1/me/preferences/pinned", { value: "handbook, notes,handbook" })).data.value).toEqual(["handbook", "notes"]);
  });

  test("a workspace you don't see can't be pinned, and the answer is the router's own 404", async () => {
    const own = await s.call(ana.token, "GET", "/v1/workspaces/secret");
    for (const r of [
      await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/secret"),
      await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/nowhere"),
      await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/Not_A_Slug"),
      await s.call(ana.token, "PUT", "/v1/me/preferences/pinned", { value: ["notes", "secret"] }),
    ]) {
      expect(r.status).toBe(404);
      expect(r.data.error.code).toBe(own.data.error.code);
      expect(r.data.error.hint).toBe(own.data.error.hint);
    }
    expect((await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/secret")).data.error.message).toBe('No workspace "secret" for you.');
    expect(await pinned(ana.token)).toEqual(["handbook", "notes"]);
  });

  test("unpinning answers the same whether it was pinned, not pinned, or doesn't exist", async () => {
    const a = await s.call(ana.token, "DELETE", "/v1/me/preferences/pinned/secret");
    const b = await s.call(ana.token, "DELETE", "/v1/me/preferences/pinned/nowhere");
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.data).toEqual(b.data);
    expect((await s.call(ana.token, "DELETE", "/v1/me/preferences/pinned/notes")).data.value).toEqual(["handbook"]);
    expect((await s.call(ana.token, "DELETE", "/v1/me/preferences/pinned/notes")).data.value).toEqual(["handbook"]);
  });

  test("a pinned workspace you stop seeing doesn't show; seen again before you change your pins, it is back", async () => {
    await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/notes");
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/handbook/members/ana@example.org");
    expect(await pinned(ana.token)).toEqual(["notes"]);
    expect((await prefs(ana.token))[0]).toMatchObject({ value: ["notes"], display: "notes" });
    await s.call(s.adminToken, "PUT", "/v1/workspaces/handbook/members/ana@example.org", { role: "reader" });
    expect(await pinned(ana.token)).toEqual(["handbook", "notes"]);

    // Changing the pins while it is hidden keeps only what she sees
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/handbook/members/ana@example.org");
    await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/old");
    await s.call(s.adminToken, "PUT", "/v1/workspaces/handbook/members/ana@example.org", { role: "reader" });
    expect(await pinned(ana.token)).toEqual(["notes", "old"]);
  });

  test("an archived workspace leaves a member's pins and can't be pinned; a server admin still pins it", async () => {
    await s.call(s.adminToken, "PUT", "/v1/me/preferences/pinned/old");
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/old/archived");
    expect(await pinned(ana.token)).toEqual(["notes"]);
    const r = await s.call(ana.token, "PUT", "/v1/me/preferences/pinned/old");
    expect([r.status, r.data.error.code]).toEqual([409, "archived"]);
    // Someone who isn't a member still learns nothing about it
    expect((await s.call(bo.token, "PUT", "/v1/me/preferences/pinned/old")).status).toBe(404);
    expect(await pinned(s.adminToken)).toEqual(["old"]);
    expect((await s.call(s.adminToken, "PUT", "/v1/me/preferences/pinned/secret")).data.value).toEqual(["old", "secret"]);
    // Brought back, it is in her pins again
    await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/old/archived");
    expect(await pinned(ana.token)).toEqual(["notes", "old"]);
  });

  test("a workspace deleted for good leaves every pin, so a new one with its id isn't pinned by anyone", async () => {
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/old/archived");
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/old", { confirm: "old" })).status).toBe(200);
    const stored = s.ctx.db.query("SELECT user_id, value FROM preferences WHERE key = 'pinned' ORDER BY user_id").all();
    expect(stored).toEqual([
      { user_id: 1, value: '["secret"]' },
      { user_id: ana.id, value: '["notes"]' },
    ]);
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "old" });
    await s.call(s.adminToken, "PUT", "/v1/workspaces/old/members/ana@example.org", { role: "reader" });
    expect(await pinned(ana.token)).toEqual(["notes"]);
  });

  test("a name that can't be a workspace is named in the error, whatever came before it", async () => {
    const r = await s.call(ana.token, "PUT", "/v1/me/preferences/pinned", { value: "notes,,notes,Bad Slug" });
    expect([r.status, r.data.error.message]).toEqual([400, 'pinned: "Bad Slug" is not a workspace id.']);
  });

  test("at most so many", async () => {
    const many = Array.from({ length: MAX_PINNED + 1 }, (_, i) => `w${i}`);
    const r = await s.call(s.adminToken, "PUT", "/v1/me/preferences/pinned", { value: many });
    expect([r.status, r.data.error.code]).toEqual([400, "invalid_value"]);
    expect(r.data.error.message).toBe(`pinned: pin at most ${MAX_PINNED} workspaces.`);
  });

  test("an account removed takes its preferences with it", async () => {
    const zoe = s.person("zoe@example.org");
    await s.call(zoe.token, "PUT", "/v1/me/preferences/filesView", { value: "tree" });
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/users/zoe@example.org", { confirm: true })).status).toBe(200);
    expect(s.ctx.db.query("SELECT COUNT(*) AS n FROM preferences WHERE user_id = ?").get(zoe.id)).toEqual({ n: 0 });
  });
});

// The web keeps its own copy of the most pins, so as not to bundle zod: it brings up no more than the server takes.
test("the web brings up no more pins than the server takes", () => {
  const max = /const MAX_PINNED = (\d+);/.exec(readFileSync(join(import.meta.dir, "../../web/src/prefs.ts"), "utf8"))?.[1];
  expect(Number(max)).toBe(MAX_PINNED);
});
