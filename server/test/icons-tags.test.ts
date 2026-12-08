// A workspace's icon and tags: who sets them, how they are written, who hears of them, and how lists filter by them.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MAX_TAGS, WORKSPACE_ICONS } from "@fontego/core";
import { openStream as open, startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string; id: number }; // admin of acme
let bea: { token: string; id: number }; // editor of acme, reader of beta
let carl: { token: string; id: number }; // in nothing

const edit = (slug: string, body: Record<string, unknown>, token = s.adminToken) => s.call(token, "PATCH", `/v1/workspaces/${slug}`, body);
const tag = (slug: string, t: string, token = s.adminToken, method = "PUT") => s.call(token, method, `/v1/workspaces/${slug}/tags/${encodeURIComponent(t)}`);
const info = async (slug: string, token = s.adminToken) => (await s.call(token, "GET", `/v1/workspaces/${slug}`)).data;
const slugs = async (token: string, query = "") => {
  const r = await s.call(token, "GET", `/v1/workspaces${query}`);
  return r.status === 200 ? r.data.workspaces.map((w: { slug: string }) => w.slug) : r;
};

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  bea = s.person("bea@example.org", "Bea");
  carl = s.person("carl@example.org", "Carl");
  for (const slug of ["acme", "beta", "secret", "old"]) expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug })).status).toBe(201);
  await s.call(s.adminToken, "PUT", "/v1/workspaces/acme/members/ana@example.org", { role: "admin" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/acme/members/bea@example.org", { role: "editor" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/beta/members/bea@example.org", { role: "reader" });
});
afterAll(() => s.stop());

describe("the icon", () => {
  test("none to start with; its admins choose one of the list, in any case, and take it away", async () => {
    expect((await info("acme")).icon).toBeNull();
    const r = await edit("acme", { icon: "Scales" }, ana.token);
    expect(r.status).toBe(200);
    expect(r.data.icon).toBe("scales");
    expect((await info("acme", bea.token)).icon).toBe("scales");
    for (const none of [null, "", "none", "NONE"]) {
      await edit("acme", { icon: "briefcase" }, ana.token);
      expect((await edit("acme", { icon: none }, ana.token)).data.icon).toBeNull();
    }
    // Left out, it stays
    await edit("acme", { icon: "briefcase" }, ana.token);
    expect((await edit("acme", { name: "Acme" }, ana.token)).data.icon).toBe("briefcase");
  });

  test("a name not in the list is a 422 that names the icons for that topic, and changes nothing", async () => {
    const r = await edit("acme", { icon: "legal", name: "Changed" }, ana.token);
    expect(r.status).toBe(422);
    expect(r.data.error.code).toBe("invalid_icon");
    expect(r.data.error.message).toBe(`"legal" is not one of Fontego's icons.`);
    expect(r.data.error.hint).toStartWith("For legal: scales.");
    expect(r.data.error.details.icons).toHaveLength(WORKSPACE_ICONS.length);
    const now = await info("acme");
    expect([now.name, now.icon]).toEqual(["Acme", "briefcase"]);
    expect((await edit("acme", { icon: "x".repeat(41) }, ana.token)).status).toBe(400);
  });

  test("the list, as this server knows it, for anyone signed in", async () => {
    const r = await s.call(carl.token, "GET", "/v1/workspace-icons");
    expect(r.status).toBe(200);
    expect(r.data.icons).toEqual(WORKSPACE_ICONS.map(({ name, themes }) => ({ name, themes })));
    expect((await fetch(`${s.url}/v1/workspace-icons`)).status).toBe(401);
  });

  test("a name this version doesn't know (a newer one wrote it) comes out as none, never as a name to draw", async () => {
    s.ctx.db.run("UPDATE workspaces SET icon = 'hologram' WHERE slug = 'beta'");
    expect((await info("beta")).icon).toBeNull();
    expect((await s.call(bea.token, "GET", "/v1/workspaces")).data.workspaces.find((w: { slug: string }) => w.slug === "beta").icon).toBeNull();
    s.ctx.db.run("UPDATE workspaces SET icon = NULL WHERE slug = 'beta'");
  });
});

describe("tags", () => {
  test("the whole list with PATCH: written as they are kept, repeats gone, in its order; text split by commas too", async () => {
    let r = await edit("acme", { tags: ["Clients", "Q4 planning", "clients", "Facturación"] }, ana.token);
    expect(r.status).toBe(200);
    expect(r.data.tags).toEqual(["clients", "q4-planning", "facturación"]);
    r = await edit("acme", { tags: "q4-planning, Clients" }, ana.token);
    expect(r.data.tags).toEqual(["q4-planning", "clients"]);
    expect((await edit("acme", { name: "Acme Inc" }, ana.token)).data.tags).toEqual(["q4-planning", "clients"]);
    expect((await edit("acme", { tags: "" }, ana.token)).data.tags).toEqual([]);
  });

  test("a tag that can't be one, or more than the most, is a 400 that says why, and changes nothing", async () => {
    await edit("acme", { tags: ["clients"] }, ana.token);
    let r = await edit("acme", { tags: ["legal", "a/b"] }, ana.token);
    expect([r.status, r.data.error.code]).toEqual([400, "invalid_body"]);
    expect(r.data.error.message).toBe(`body tags: "a/b" can't be a tag: use letters, digits and dashes.`);
    r = await edit("acme", { tags: Array.from({ length: MAX_TAGS + 1 }, (_, i) => `t${i}`) }, ana.token);
    expect(r.status).toBe(400);
    expect(r.data.error.message).toContain(`at most ${MAX_TAGS} tags`);
    expect((await info("acme")).tags).toEqual(["clients"]);
  });

  test("one at a time: added at the end, once; taken away, the same answer whether it was there or not", async () => {
    expect((await tag("acme", "Legal", ana.token)).data.tags).toEqual(["clients", "legal"]);
    expect((await tag("acme", "LEGAL", ana.token)).data.tags).toEqual(["clients", "legal"]);
    expect((await tag("acme", "Q4 planning", ana.token)).data.tags).toEqual(["clients", "legal", "q4-planning"]);
    expect((await tag("acme", "legal", ana.token, "DELETE")).data.tags).toEqual(["clients", "q4-planning"]);
    const again = await tag("acme", "legal", ana.token, "DELETE");
    expect([again.status, again.data.tags]).toEqual([200, ["clients", "q4-planning"]]);
    const bad = await tag("acme", "#legal", ana.token);
    expect([bad.status, bad.data.error.code]).toEqual([400, "invalid_tag"]);
  });

  test(`the ${MAX_TAGS + 1}th is a 422 that says how to make room`, async () => {
    await edit("acme", { tags: Array.from({ length: MAX_TAGS }, (_, i) => `t${i}`) }, ana.token);
    const r = await tag("acme", "one-more", ana.token);
    expect([r.status, r.data.error.code]).toEqual([422, "too_many_tags"]);
    expect(r.data.error.hint).toBe("Take one away first: fontego workspace untag acme TAG.");
    // One it has already is no change, even when full
    expect((await tag("acme", "t3", ana.token)).status).toBe(200);
  });

  test("two admins adding at once both get theirs", async () => {
    await edit("acme", { tags: [] }, ana.token);
    const names = ["a1", "a2", "a3", "a4", "a5", "a6"];
    await Promise.all(names.map((n, i) => tag("acme", n, i % 2 ? ana.token : s.adminToken)));
    expect([...(await info("acme")).tags].sort()).toEqual(names);
  });

  test("adding or taking one away tells the people of the workspace that their list changed", async () => {
    const ac = new AbortController();
    const res = await fetch(`${s.url}/v1/events`, { headers: { authorization: `Bearer ${bea.token}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    let text = "";
    const until = async (what: string) => {
      const end = Date.now() + 3000;
      while (!text.includes(what)) {
        if (Date.now() > end) throw new Error(`no ${what} in ${text}`);
        const { value } = await reader.read();
        text += new TextDecoder().decode(value);
      }
    };
    await until("event: ready");
    await tag("acme", "launch", ana.token);
    await until(`event: workspaces\ndata: {"type":"workspaces","workspace":"acme"}`);
    ac.abort();
  });
});

describe("who may", () => {
  test("only the workspace's admins and server admins; an editor or reader gets 403, someone outside 404", async () => {
    for (const [token, status] of [
      [bea.token, 403],
      [carl.token, 404],
    ] as const) {
      expect((await edit("acme", { icon: "flag" }, token)).status).toBe(status);
      expect((await edit("acme", { tags: ["x"] }, token)).status).toBe(status);
      expect((await tag("acme", "x", token)).status).toBe(status);
      expect((await tag("acme", "x", token, "DELETE")).status).toBe(status);
    }
    expect((await tag("beta", "x", bea.token)).status).toBe(403);
    // The 404 is the router's, the same as for a workspace that doesn't exist
    const outside = (await tag("acme", "x", carl.token)).data.error;
    const nowhere = (await tag("nowhere", "x", carl.token)).data.error;
    expect({ ...outside, message: outside.message.replace("acme", "?") }).toEqual({ ...nowhere, message: nowhere.message.replace("nowhere", "?") });
    expect((await tag("secret", "x", s.adminToken)).status).toBe(200);
    await tag("secret", "x", s.adminToken, "DELETE");
  });

  test("nobody changes an archived workspace's icon or tags", async () => {
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/old/archived");
    try {
      for (const r of [await edit("old", { icon: "archive" }), await edit("old", { tags: ["x"] }), await tag("old", "x"), await tag("old", "x", s.adminToken, "DELETE")]) {
        expect([r.status, r.data.error.code]).toEqual([409, "archived"]);
      }
    } finally {
      await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/old/archived");
    }
  });
});

describe("the tags in use, and filtering by them", () => {
  beforeAll(async () => {
    await edit("acme", { tags: ["clients", "legal"] });
    await edit("beta", { tags: ["clients", "internal"] });
    await edit("secret", { tags: ["merger", "legal"] });
    await edit("old", { tags: ["retired", "clients"] });
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/old/archived");
  });
  afterAll(() => s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/old/archived"));

  test("only from the workspaces you see, counted among them: someone outside never hears of a tag", async () => {
    expect((await s.call(bea.token, "GET", "/v1/tags")).data).toEqual({
      tags: [
        { name: "clients", workspaces: 2 },
        { name: "internal", workspaces: 1 },
        { name: "legal", workspaces: 1 },
      ],
    });
    expect((await s.call(carl.token, "GET", "/v1/tags")).data).toEqual({ tags: [] });
    // A server admin's lists: every workspace but the archived ones
    expect((await s.call(s.adminToken, "GET", "/v1/tags")).data.tags).toEqual([
      { name: "clients", workspaces: 2 },
      { name: "internal", workspaces: 1 },
      { name: "legal", workspaces: 2 },
      { name: "merger", workspaces: 1 },
    ]);
    expect((await fetch(`${s.url}/v1/tags`)).status).toBe(401);
  });

  test("?tag= keeps those with every one, written as you like; never one you don't see", async () => {
    expect(await slugs(bea.token, "?tag=clients")).toEqual(["acme", "beta"]);
    expect(await slugs(bea.token, "?tag=CLIENTS,Legal")).toEqual(["acme"]);
    expect(await slugs(bea.token, "?tag=merger")).toEqual([]);
    expect(await slugs(carl.token, "?tag=legal")).toEqual([]);
    expect(await slugs(s.adminToken, "?tag=legal")).toEqual(["acme", "secret"]);
    expect(await slugs(s.adminToken, "?tag=retired")).toEqual([]);
    expect(await slugs(bea.token, "?tag=")).toEqual(["acme", "beta"]);
    const bad = await slugs(bea.token, "?tag=a%2Fb");
    expect([bad.status, bad.data.error.code]).toEqual([400, "invalid_query"]);
  });

  test("every workspace in a list brings its icon and tags, with no call of its own", async () => {
    const list = (await s.call(bea.token, "GET", "/v1/workspaces")).data.workspaces;
    expect(list.map((w: { slug: string; tags: string[]; icon: string | null }) => [w.slug, w.icon, w.tags])).toEqual([
      ["acme", "briefcase", ["clients", "legal"]],
      ["beta", null, ["clients", "internal"]],
    ]);
  });
});

describe("a tag in every workspace at once, for server admins", () => {
  beforeAll(async () => {
    await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/old/archived");
    await edit("acme", { tags: ["clients", "legal", "q4"] });
    await edit("beta", { tags: ["internal", "clients"] });
    await edit("secret", { tags: ["merger", "legal"] });
    await edit("old", { tags: ["retired", "clients"] });
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/old/archived");
  });
  afterAll(() => s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/old/archived"));
  const all = async () => (await s.call(s.adminToken, "GET", "/v1/admin/tags")).data.tags;
  const tagsOf = async (slug: string) => (await info(slug)).tags;

  test("every tag of every workspace, archived ones too, with how many have it and how many of those are archived", async () => {
    expect(await all()).toEqual([
      { name: "clients", workspaces: 3, archived: 1 },
      { name: "internal", workspaces: 1, archived: 0 },
      { name: "legal", workspaces: 2, archived: 0 },
      { name: "merger", workspaces: 1, archived: 0 },
      { name: "q4", workspaces: 1, archived: 0 },
      { name: "retired", workspaces: 1, archived: 1 },
    ]);
  });

  test("only server admins: an admin of a workspace gets 403, as for the rest of Admin, and nothing changes", async () => {
    for (const token of [ana.token, bea.token, carl.token]) {
      for (const [method, path, body] of [
        ["GET", "/v1/admin/tags", undefined],
        ["PATCH", "/v1/admin/tags/legal", { name: "law" }],
        ["DELETE", "/v1/admin/tags/legal", undefined],
      ] as const) {
        const r = await s.call(token, method, path, body);
        expect(r.status).toBe((await s.call(token, "GET", "/v1/admin/workspaces")).status);
        expect(r.status).toBe(403);
      }
    }
    expect(await tagsOf("acme")).toEqual(["clients", "legal", "q4"]);
  });

  test("renamed where it was in each list, written as it is kept; the answer names the workspaces that changed", async () => {
    const r = await s.call(s.adminToken, "PATCH", "/v1/admin/tags/LEGAL", { name: "Legal Team" });
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ tag: "legal", to: "legal-team", workspaces: ["acme", "secret"] });
    expect(await tagsOf("acme")).toEqual(["clients", "legal-team", "q4"]);
    expect(await tagsOf("secret")).toEqual(["merger", "legal-team"]);
    // Again: nothing has it now, so nothing changes, and the answer says so
    expect((await s.call(s.adminToken, "PATCH", "/v1/admin/tags/legal", { name: "law" })).data).toEqual({ tag: "legal", to: "law", workspaces: [] });
  });

  test("to a tag a workspace has already, the two become one, where the first of them was", async () => {
    const r = await s.call(s.adminToken, "PATCH", "/v1/admin/tags/internal", { name: "clients" });
    expect(r.data.workspaces).toEqual(["beta"]);
    expect(await tagsOf("beta")).toEqual(["clients"]);
    // Archived ones too, so nothing is left with the old name when it comes back
    expect((await s.call(s.adminToken, "PATCH", "/v1/admin/tags/retired", { name: "past" })).data.workspaces).toEqual(["old"]);
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/old")).data.tags).toEqual(["past", "clients"]);
  });

  test("taken away from every workspace; the same answer shape whether any had it or not", async () => {
    const r = await s.call(s.adminToken, "DELETE", "/v1/admin/tags/Clients");
    expect(r.data).toEqual({ tag: "clients", to: null, workspaces: ["acme", "beta", "old"] });
    expect(await tagsOf("acme")).toEqual(["legal-team", "q4"]);
    expect(await tagsOf("beta")).toEqual([]);
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/tags/clients")).data).toEqual({ tag: "clients", to: null, workspaces: [] });
    expect((await all()).map((t: { name: string }) => t.name)).toEqual(["legal-team", "merger", "past", "q4"]);
  });

  test("a name that can't be a tag is a 400 that says why, and changes nothing", async () => {
    for (const [path, body] of [
      ["/v1/admin/tags/q4", { name: "a/b" }],
      ["/v1/admin/tags/q4", { name: "" }],
      ["/v1/admin/tags/q4", {}],
      ["/v1/admin/tags/a%2Fb", { name: "fine" }],
    ] as const) {
      const r = await s.call(s.adminToken, "PATCH", path, body);
      expect(r.status).toBe(400);
      expect(r.data.error.message).toBeString();
    }
    expect(await tagsOf("acme")).toEqual(["legal-team", "q4"]);
  });

  test("everyone who reads a workspace that changed hears that their list changed; someone in none of them doesn't", async () => {
    await edit("beta", { tags: ["shared"] });
    await edit("acme", { tags: ["legal-team", "q4", "shared"] });
    const reader = await open(s.url, bea.token);
    const outside = await open(s.url, carl.token);
    try {
      for (const st of [reader, outside]) await st.next("ready");
      // One event for the whole change, not one per workspace: the list is read again once
      expect((await s.call(s.adminToken, "PATCH", "/v1/admin/tags/shared", { name: "common" })).data.workspaces).toEqual(["acme", "beta"]);
      expect(await reader.next("workspaces")).toEqual({ type: "workspaces", workspace: null });
      // A commit everyone of acme hears comes after it: by then, anything else would have come too
      await s.call(ana.token, "POST", "/v1/workspaces/acme/changes", { baseCommit: null, message: "Marker", client: "fontego", ops: [{ op: "put", path: "marker.md", content: "m", baseHash: null }] });
      await reader.next("commit");
      expect(reader.got.filter((g) => g.type === "workspaces")).toHaveLength(1);
      expect(outside.got.some((g) => g.type === "workspaces")).toBe(false);
    } finally {
      reader.close();
      outside.close();
    }
  });
});
