// The parts in beta (core's BETA_FEATURES: today extensions): a new instance has them off, and while off nobody sees
// them, not in the web app, nor in the MCP, nor in the list of extensions; a server admin turns each on with its
// setting, and then each carries the mark "(beta)": in the commands, the MCP's tools and the admin's settings, under
// Beta.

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
