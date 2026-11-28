// What goes in each top-level folder: who reads and sets the lines, where they show, and how they never lie when a
// folder is moved or deleted.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MAX_FOLDER_DESCRIPTION, MAX_FOLDER_DESCRIPTIONS } from "@fontego/core";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let owner: { token: string }; // an admin of the workspace, not of the server
let editor: { token: string };
let reader: { token: string };
let outsider: { token: string };

const write = (ops: unknown[]) => s.call(s.adminToken, "POST", "/v1/workspaces/team/changes", { baseCommit: null, ops });
const hashOf = async (path: string) => (await s.call(s.adminToken, "GET", `/v1/workspaces/team/files/${path}?meta=1`)).data.hash as string;
const folders = async (token = reader.token) => (await s.call(token, "GET", "/v1/workspaces/team/folders")).data.folders;
const describeAs = (token: string, folder: string, description: string) => s.call(token, "PUT", `/v1/workspaces/team/folders/${folder}`, { description });

beforeAll(async () => {
  s = startTestServer();
  owner = s.person("olga@example.org", "Olga");
  editor = s.person("ed@example.org");
  reader = s.person("rita@example.org");
  outsider = s.person("otto@example.org");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "team" });
  for (const [email, role] of [["olga@example.org", "admin"], ["ed@example.org", "editor"], ["rita@example.org", "reader"]]) {
    await s.call(s.adminToken, "PUT", `/v1/workspaces/team/members/${email}`, { role });
  }
  await write([
    { op: "put", path: "clients/acme/notes.md", content: "a\n", baseHash: null },
    { op: "put", path: "knowledge/prices.md", content: "b\n", baseHash: null },
    { op: "put", path: ".agents/skills/x.md", content: "c\n", baseHash: null },
    { op: "put", path: "README.md", content: "# Team\n", baseHash: null },
  ]);
});
afterAll(() => s.stop());

describe("who reads and who writes", () => {
  test("every top-level folder, hidden ones too, comes with its line or none", async () => {
    expect(await folders()).toEqual([
      { path: ".agents", description: null, exists: true },
      { path: "clients", description: null, exists: true },
      { path: "knowledge", description: null, exists: true },
    ]);
  });

  test("the workspace's admins set them; an editor gets 403, someone outside 404, as if it didn't exist", async () => {
    const r = await describeAs(owner.token, "clients", "  One folder per client: context, meetings and proposals.  ");
    expect(r.status).toBe(200);
    expect(r.data.folders[1]).toMatchObject({ path: "clients", description: "One folder per client: context, meetings and proposals.", exists: true, updatedBy: "Olga" });
    expect(Date.parse(r.data.folders[1].updatedAt)).toBeGreaterThan(0);
    expect((await describeAs(editor.token, "knowledge", "What we sell")).status).toBe(403);
    expect((await describeAs(reader.token, "knowledge", "What we sell")).status).toBe(403);
    const out = await describeAs(outsider.token, "knowledge", "What we sell");
    expect(out.status).toBe(404);
    expect(out.data.error.message).toBe('No workspace "team" for you.');
    expect((await s.call(outsider.token, "GET", "/v1/workspaces/team/folders")).status).toBe(404);
    expect((await s.call(outsider.token, "DELETE", "/v1/workspaces/team/folders/clients")).status).toBe(404);
    // A server admin is an admin of every workspace.
    expect((await describeAs(s.adminToken, "knowledge", "What we sell and at what price.")).status).toBe(200);
    expect((await folders()).map((f: any) => f.description)).toEqual([null, "One folder per client: context, meetings and proposals.", "What we sell and at what price."]);
  });

  test("setting it again changes it; taking it away twice is the same as once", async () => {
    expect((await describeAs(owner.token, ".agents", "Skills for everyone's agents")).status).toBe(200);
    expect((await describeAs(owner.token, ".agents", "Skills for our agents")).data.folders[0].description).toBe("Skills for our agents");
    for (let i = 0; i < 2; i++) {
      const r = await s.call(owner.token, "DELETE", "/v1/workspaces/team/folders/.agents");
      expect(r.status).toBe(200);
      expect(r.data.folders[0]).toEqual({ path: ".agents", description: null, exists: true });
    }
    expect((await s.call(editor.token, "DELETE", "/v1/workspaces/team/folders/clients")).status).toBe(403);
  });
});

describe("what a line can be", () => {
  test("one line, not empty, and not too long", async () => {
    for (const bad of ["", "   ", "two\nlines", "a\ttab", "x".repeat(MAX_FOLDER_DESCRIPTION + 1)]) {
      const r = await describeAs(owner.token, "knowledge", bad);
      expect([bad.slice(0, 5), r.status, r.data.error.code]).toEqual([bad.slice(0, 5), 400, "invalid_body"]);
    }
    expect((await describeAs(owner.token, "knowledge", "x".repeat(MAX_FOLDER_DESCRIPTION))).status).toBe(200);
    await describeAs(owner.token, "knowledge", "What we sell and at what price.");
  });

  test("only top-level folders that are there; a deeper one is pointed to its README", async () => {
    const deep = await describeAs(owner.token, "clients/acme", "Acme");
    expect(deep.status).toBe(422);
    expect(deep.data.error.code).toBe("not_top_folder");
    expect(deep.data.error.hint).toContain("README.md");
    const none = await describeAs(owner.token, "drafts", "Drafts");
    expect([none.status, none.data.error.code]).toEqual([404, "no_folder"]);
    expect(none.data.error.hint).toBe("See its top-level folders with `fontego ls team`.");
    const file = await describeAs(owner.token, "README.md", "The readme");
    expect([file.status, file.data.error.code]).toEqual([422, "not_a_folder"]);
    // Encoded, so fetch doesn't resolve the dots before they reach the server
    for (const bad of [".git", ".fontego", "a%2F..%2Fclients"]) {
      const r = await describeAs(owner.token, bad, "No");
      expect([bad, r.status]).toEqual([bad, 400]);
    }
    // A trailing slash names the same folder
    expect((await describeAs(owner.token, "clients/", "One folder per client: context, meetings and proposals.")).status).toBe(200);
  });

  test("an archived workspace's lines can be read, not changed", async () => {
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/team/archived");
    try {
      expect((await folders()).length).toBe(3);
      const r = await describeAs(s.adminToken, "clients", "Changed");
      expect([r.status, r.data.error.code]).toEqual([409, "archived"]);
      expect((await s.call(s.adminToken, "DELETE", "/v1/workspaces/team/folders/clients")).status).toBe(409);
    } finally {
      await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/team/archived");
    }
  });
});

describe("where they show", () => {
  test("the workspace brings its folders", async () => {
    const r = await s.call(reader.token, "GET", "/v1/workspaces/team");
    expect(r.data.slug).toBe("team");
    expect(r.data.folders.map((f: any) => [f.path, f.description])).toEqual([
      [".agents", null],
      ["clients", "One folder per client: context, meetings and proposals."],
      ["knowledge", "What we sell and at what price."],
    ]);
  });

  test("a listing that reaches the top says what goes in each folder; deeper ones and files don't carry one", async () => {
    const top = (await s.call(reader.token, "GET", "/v1/workspaces/team/tree")).data.entries;
    expect(top.find((e: any) => e.path === "clients").description).toBe("One folder per client: context, meetings and proposals.");
    expect(top.find((e: any) => e.path === ".agents").description).toBeUndefined();
    expect(top.find((e: any) => e.path === "README.md").description).toBeUndefined();
    const all = (await s.call(reader.token, "GET", "/v1/workspaces/team/tree?recursive=1")).data.entries;
    expect(all.find((e: any) => e.path === "knowledge/prices.md").description).toBeUndefined();
    const inside = (await s.call(reader.token, "GET", "/v1/workspaces/team/tree?path=clients")).data.entries;
    expect(inside.every((e: any) => e.description === undefined)).toBe(true);
  });
});

describe("a folder that goes", () => {
  test("its line stays, marked as gone, out of listings, until an admin takes it away; if it comes back, so does the line", async () => {
    // Moved: knowledge/ becomes catalog/
    await s.call(s.adminToken, "POST", "/v1/workspaces/team/changes", {
      baseCommit: null,
      ops: [{ op: "move", from: "knowledge/prices.md", to: "catalog/prices.md", baseHash: await hashOf("knowledge/prices.md") }],
    });
    expect(await folders()).toEqual([
      { path: ".agents", description: null, exists: true },
      { path: "catalog", description: null, exists: true },
      expect.objectContaining({ path: "clients", exists: true }),
      expect.objectContaining({ path: "knowledge", description: "What we sell and at what price.", exists: false }),
    ]);
    const top = (await s.call(reader.token, "GET", "/v1/workspaces/team/tree")).data.entries;
    expect(top.map((e: any) => e.path)).not.toContain("knowledge");

    // Back again: its line is there
    await write([{ op: "put", path: "knowledge/new.md", content: "n\n", baseHash: null }]);
    expect((await folders()).find((f: any) => f.path === "knowledge")).toMatchObject({ exists: true, description: "What we sell and at what price." });

    // Gone again, and taken away: nothing left of it
    await s.call(s.adminToken, "POST", "/v1/workspaces/team/changes", { baseCommit: null, ops: [{ op: "delete", path: "knowledge/new.md", baseHash: await hashOf("knowledge/new.md") }] });
    expect((await s.call(owner.token, "DELETE", "/v1/workspaces/team/folders/knowledge")).status).toBe(200);
    expect((await folders()).map((f: any) => f.path)).toEqual([".agents", "catalog", "clients"]);
  });

  test("a workspace with no files has no folders, and its old lines show as gone", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "empty" });
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/empty/folders")).data.folders).toEqual([]);
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/empty/folders/anything", { description: "No" })).data.error.code).toBe("no_folder");
  });
});

describe("limits and clean-up", () => {
  test("at most so many lines per workspace; changing one already there still works", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "big" });
    const ops = Array.from({ length: MAX_FOLDER_DESCRIPTIONS + 1 }, (_, i) => ({ op: "put", path: `f${String(i).padStart(3, "0")}/x.md`, content: "x\n", baseHash: null }));
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces/big/changes", { baseCommit: null, ops })).status).toBe(201);
    for (let i = 0; i < MAX_FOLDER_DESCRIPTIONS; i++) {
      expect((await s.call(s.adminToken, "PUT", `/v1/workspaces/big/folders/f${String(i).padStart(3, "0")}`, { description: `Folder ${i}` })).status).toBe(200);
    }
    const last = await s.call(s.adminToken, "PUT", `/v1/workspaces/big/folders/f${String(MAX_FOLDER_DESCRIPTIONS).padStart(3, "0")}`, { description: "One too many" });
    expect([last.status, last.data.error.code]).toEqual([422, "too_many_folders"]);
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/big/folders/f000", { description: "Changed" })).status).toBe(200);
  });

  test("deleting a workspace for good takes its lines with it", async () => {
    const count = () => (s.ctx.db.query("SELECT COUNT(*) AS n FROM folder_descriptions").get() as { n: number }).n;
    const before = count();
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/big/archived");
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/big", { confirm: "big" })).status).toBe(200);
    expect(count()).toBe(before - MAX_FOLDER_DESCRIPTIONS);
    expect((await folders()).find((f: any) => f.path === "clients").description).toBe("One folder per client: context, meetings and proposals.");
  });
});

// The web keeps its own copy of the longest line, so as not to bundle zod: it has to say what the server checks.
test("the web lets a line be as long as the server does", () => {
  const max = /const MAX_FOLDER_DESCRIPTION = (\d+);/.exec(readFileSync(join(import.meta.dir, "../../web/src/workspace/panels.ts"), "utf8"))?.[1];
  expect(Number(max)).toBe(MAX_FOLDER_DESCRIPTION);
});
