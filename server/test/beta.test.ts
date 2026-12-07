// The parts in beta (core's BETA_FEATURES: today extensions): a new instance has them off, and while off nobody sees
// them, not in the web app, nor in the MCP, nor in the list of extensions; a server admin turns each on with its
// setting, and then each carries the mark "(beta)": in the commands, the MCP's tools and the admin's settings, under
// Beta. Conversations left beta on 2026-12-07: on in a new instance, unmarked, kept until someone deletes them.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { BETA_FEATURES } from "@fontego/core";
import { startTestServer, tempDir, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string; id: number }; // editor of team
const open: Client[] = [];

async function mcp(token: string): Promise<Client> {
  const c = new Client({ name: "test-client", version: "1.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${s.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  open.push(c);
  return c;
}

const setting = (key: string, value: boolean | null) =>
  value === null ? s.call(s.adminToken, "DELETE", `/v1/admin/settings/${key}`) : s.call(s.adminToken, "PUT", `/v1/admin/settings/${key}`, { value });
const page = async () => (await (await fetch(`${s.url}/`)).text()).match(/data-beta="([^"]*)"/)?.[1];

beforeAll(async () => {
  // One extension installed, to see it offered only while extensions are on
  const extensions = tempDir("fontego-beta-ext-");
  mkdirSync(join(extensions, "probe"));
  writeFileSync(
    join(extensions, "probe", "fontego-extension.json"),
    JSON.stringify({ id: "probe", name: "Probe", version: "1.0.0", description: "A probe.", views: [{ id: "map", name: "Map", where: "files", page: "index.html" }] }),
  );
  writeFileSync(join(extensions, "probe", "index.html"), "<!doctype html><title>Probe</title>");
  s = startTestServer({ env: { FONTEGO_EXTENSIONS_DIR: extensions } });
  ana = s.person("ana@example.org", "Ana");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "team" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/ana@example.org", { role: "editor" });
});
afterAll(async () => {
  for (const c of open) await c.close().catch(() => {});
  s.stop();
});

describe("a new instance", () => {
  test("has every part in beta off, each with its switch under Beta in the admin's settings", async () => {
    const list = (await s.call(s.adminToken, "GET", "/v1/admin/settings")).data.settings as Array<{ key: string; group: string; value: unknown; default: unknown; description: string }>;
    for (const f of Object.values(BETA_FEATURES)) {
      const entry = list.find((e) => e.key === f.setting)!;
      expect(entry).toMatchObject({ group: "beta", value: false, default: false });
      expect(entry.description).toContain("(beta)");
    }
  });

  test("shows nothing of them: the web app knows none is on, no extension is offered or served", async () => {
    expect(await page()).toBe("");
    const ext = await s.call(ana.token, "GET", "/v1/extensions");
    expect(ext.data).toMatchObject({ enabled: false, extensions: [] });
    expect(ext.data.off).toContain("fontego admin settings set extensions.enabled true");
    expect((await fetch(`${s.url}/x/probe/index.html`)).status).toBe(404);
  });
});

describe("their commands", () => {
  test("say which part in beta each belongs to, so fontego's help marks them", async () => {
    const commands = (await s.call(ana.token, "GET", "/v1/commands")).data.commands as Array<{ name: string; beta?: string }>;
    expect(commands.find((c) => c.name === "extensions")!.beta).toBe("extensions");
    expect(commands.find((c) => c.name === "workspaces")!.beta).toBeUndefined();
  });
});

describe("turned on by a server admin", () => {
  beforeAll(async () => {
    for (const f of Object.values(BETA_FEATURES)) expect((await setting(f.setting, true)).status).toBe(200);
  });

  test("the web app's page knows which are on", async () => {
    expect(await page()).toBe("extensions");
  });

  test("extensions are offered and served", async () => {
    const ext = await s.call(ana.token, "GET", "/v1/extensions");
    expect(ext.data.enabled).toBe(true);
    expect(ext.data.off).toBeUndefined();
    expect(ext.data.extensions.map((e: { id: string }) => e.id)).toEqual(["probe"]);
    expect((await fetch(`${s.url}/x/probe/index.html`)).status).toBe(200);
  });

  test("going back to the default turns them off again", async () => {
    for (const f of Object.values(BETA_FEATURES)) expect((await setting(f.setting, null)).status).toBe(200);
    expect(await page()).toBe("");
    expect((await fetch(`${s.url}/x/probe/index.html`)).status).toBe(404);
  });
});

describe("conversations, out of beta since 2026-12-07", () => {
  test("a new instance has them on, under Conversations in the admin's settings, kept until someone deletes them", async () => {
    const list = (await s.call(s.adminToken, "GET", "/v1/admin/settings")).data.settings as Array<{ key: string; group: string; value: unknown; default: unknown; description: string }>;
    expect(list.find((e) => e.key === "conversations.enabled")).toMatchObject({ group: "conversations", value: true, default: true });
    expect(list.find((e) => e.key === "conversations.keepDays")).toMatchObject({ group: "conversations", value: 0, default: 0 });
    expect(list.find((e) => e.key === "conversations.enabled")!.description).not.toContain("(beta)");
    expect((await s.call(ana.token, "POST", "/v1/workspaces/team/conversations", { title: "k" })).status).toBe(201);
  });

  test("unmarked: their commands, the MCP's tools, and the MCP tells agents of them", async () => {
    const commands = (await s.call(ana.token, "GET", "/v1/commands")).data.commands as Array<{ name: string; beta?: string }>;
    const mine = commands.filter((c) => c.name === "conversations" || c.name.startsWith("conversations "));
    expect(mine.length).toBe(7);
    for (const c of mine) expect(c.beta).toBeUndefined();
    const c = await mcp(ana.token);
    const tools = (await c.listTools()).tools.filter((t) => t.name.startsWith("conversations"));
    expect(tools.map((t) => t.name).sort()).toEqual(["conversations", "conversations_close", "conversations_delete", "conversations_reopen", "conversations_send", "conversations_show", "conversations_start"]);
    for (const t of tools) expect(t.title).not.toContain("(beta)");
    expect(c.getInstructions()).toContain("conversations_show");
  });

  test("a server admin turns them off: nothing new is opened, the MCP no longer tells of them, and the hint says how to turn them on", async () => {
    expect((await setting("conversations.enabled", false)).status).toBe(200);
    try {
      const r = await s.call(ana.token, "POST", "/v1/workspaces/team/conversations", { title: "k2" });
      expect(r.status).toBe(403);
      expect(r.data.error).toMatchObject({ code: "conversations_off" });
      expect(r.data.error.hint).toContain("fontego admin settings set conversations.enabled true");
      const c = await mcp(ana.token);
      expect(c.getInstructions()).not.toContain("conversations_show");
      expect(await page()).toBe("");
    } finally {
      await setting("conversations.enabled", null);
    }
  });
});
