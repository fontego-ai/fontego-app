// The categories workspaces can have: any text, or one of the instance's list (setting workspaces.categories).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string };

const setList = (value: string[] | string) => s.call(s.adminToken, "PUT", "/v1/admin/settings/workspaces.categories", { value });
const categories = async (token: string) => (await s.call(token, "GET", "/v1/categories")).data;
const create = (slug: string, category?: string) => s.call(s.adminToken, "POST", "/v1/workspaces", { slug, ...(category !== undefined ? { category } : {}) });
const edit = (slug: string, body: Record<string, string>, token = s.adminToken) => s.call(token, "PATCH", `/v1/workspaces/${slug}`, body);

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org");
  await create("acme", "Clients");
  await create("handbook", "Internal");
  await create("beta", "clients");
  await create("misc");
  await s.call(s.adminToken, "PUT", "/v1/workspaces/acme/members/ana@example.org", { role: "admin" });
});
afterAll(() => s.stop());

describe("without a list", () => {
  test("any text goes; the ones in use come by name, counted among the workspaces you see", async () => {
    expect(await categories(s.adminToken)).toEqual({
      fixed: false,
      categories: [
        { name: "Clients", workspaces: 1 },
        { name: "clients", workspaces: 1 },
        { name: "Internal", workspaces: 1 },
      ],
    });
    // Ana sees only acme: nothing tells her of the others
    expect(await categories(ana.token)).toEqual({ fixed: false, categories: [{ name: "Clients", workspaces: 1 }] });
    expect((await fetch(`${s.url}/v1/categories`)).status).toBe(401);
  });
});

describe("with a list", () => {
  test("it is a setting, checked like any other", async () => {
    for (const bad of [["Clients", "clients"], ["A, B"], ["x".repeat(101)], Array.from({ length: 101 }, (_, i) => `c${i}`)]) {
      const r = await setList(bad);
      expect([r.status, r.data.error.code]).toEqual([400, "invalid_value"]);
    }
    const r = await setList("Clients, Internal,Projects");
    expect(r.data).toMatchObject({ key: "workspaces.categories", value: ["Clients", "Internal", "Projects"], display: "Clients, Internal, Projects" });
  });

  test("everyone with a session reads it, in its order, with how many of theirs have each", async () => {
    expect(await categories(s.adminToken)).toEqual({
      fixed: true,
      categories: [
        { name: "Clients", workspaces: 1 },
        { name: "Internal", workspaces: 1 },
        { name: "Projects", workspaces: 0 },
      ],
    });
    expect((await categories(ana.token)).categories.map((c: any) => [c.name, c.workspaces])).toEqual([
      ["Clients", 1],
      ["Internal", 0],
      ["Projects", 0],
    ]);
  });

  test("creating a workspace takes one of the list or none, spelled as the list spells it", async () => {
    const r = await create("gamma", "Prospects");
    expect([r.status, r.data.error.code]).toEqual([422, "invalid_category"]);
    expect(r.data.error.message).toBe('"Prospects" is not one of this Fontego\'s categories: Clients, Internal, Projects.');
    expect(r.data.error.details).toEqual({ categories: ["Clients", "Internal", "Projects"] });
    expect(r.data.error.hint).toContain("fontego admin settings set workspaces.categories");
    // Nothing of it was made
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/gamma")).status).toBe(404);
    expect((await create("gamma", "  projects ")).data.category).toBe("Projects");
    expect((await create("delta")).data.category).toBe("");
    expect((await create("eps", "")).data.category).toBe("");
  });

  test("a workspace keeps a category from before the list until someone changes it", async () => {
    // beta has "clients", which the list spells "Clients": editing its name keeps it as it is
    const named = await edit("beta", { name: "Beta", category: "clients", description: "The beta" });
    expect(named.status).toBe(200);
    expect(named.data).toMatchObject({ name: "Beta", category: "clients" });
    expect((await edit("beta", { name: "Beta 2" })).data.category).toBe("clients");
    // Changing it checks the new one
    const bad = await edit("beta", { category: "Others" });
    expect([bad.status, bad.data.error.code]).toEqual([422, "invalid_category"]);
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/beta")).data.category).toBe("clients");
    expect((await edit("beta", { category: "INTERNAL" })).data.category).toBe("Internal");
    // Once changed, the old one is no longer allowed back
    expect((await edit("beta", { category: "clients" })).data.category).toBe("Clients");
    expect((await edit("beta", { category: "" })).data.category).toBe("");
  });

  test("a workspace's admin who isn't a server admin is held to the same list", async () => {
    expect((await edit("acme", { category: "Nope" }, ana.token)).status).toBe(422);
    expect((await edit("acme", { category: "Internal" }, ana.token)).data.category).toBe("Internal");
  });

  test("an empty list is any text again", async () => {
    expect((await setList([])).data.display).toBe("(none)");
    expect((await edit("acme", { category: "Whatever" })).data.category).toBe("Whatever");
    expect((await categories(ana.token)).fixed).toBe(false);
  });
});

describe("pinned by the server's config", () => {
  test("from the environment, and every way to create a workspace checks it", async () => {
    const t = startTestServer({ env: { FONTEGO_WORKSPACES_CATEGORIES: "Clients,Internal" } });
    try {
      expect((await t.call(t.adminToken, "GET", "/v1/categories")).data).toEqual({ fixed: true, categories: [{ name: "Clients", workspaces: 0 }, { name: "Internal", workspaces: 0 }] });
      expect((await t.call(t.adminToken, "PUT", "/v1/admin/settings/workspaces.categories", { value: ["Other"] })).data.error.code).toBe("pinned");
      // The server's own command goes through the same createWorkspace
      const { createWorkspace, sourceFrom } = await import("../src/workspaces/import.ts");
      const admin = t.ctx.users.byEmail("admin@example.org")!;
      const who = { user: admin, by: { type: "token" as const, id: 1 }, client: "fontego-server", agent: null };
      await expect(createWorkspace(t.ctx, "x", { category: "Other" }, sourceFrom({}), who as never)).rejects.toMatchObject({ code: "invalid_category" });
      expect((await createWorkspace(t.ctx, "y", { category: "internal" }, sourceFrom({}), who as never)).row.category).toBe("Internal");
    } finally {
      t.stop();
    }
  });
});
