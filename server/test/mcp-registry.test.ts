// Fontego's entry in the official MCP Registry (server.json, scripts/mcp-registry.ts): what each release publishes.
// The registry itself checks the schema when the release publishes it; these are the promises it can't check.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { proxyPackage, registryEntry, type Entry } from "../../scripts/mcp-registry.ts";
import { VERSION } from "../src/config.ts";

const ROOT = join(import.meta.dir, "../..");
const base = JSON.parse(readFileSync(join(ROOT, "server.json"), "utf8")) as Entry & Record<string, any>;
const serverVersion = JSON.parse(readFileSync(join(ROOT, "server/package.json"), "utf8")).version as string;

describe("server.json", () => {
  test("names Fontego's namespace, which fontego.ai's DNS record proves, and leaves the version to each release", () => {
    expect(base.name).toBe("ai.fontego/fontego");
    expect(base.version).toBeUndefined();
    expect(base.$schema).toMatch(/^https:\/\/static\.modelcontextprotocol\.io\/schemas\/[\d-]+\/server\.schema\.json$/);
  });

  test("fits the registry's limits and names only public https addresses", () => {
    expect(base.description.length).toBeLessThanOrEqual(100);
    expect(base.title.length).toBeLessThanOrEqual(100);
    expect(base.repository).toMatchObject({ url: "https://github.com/fontego-ai/fontego-app", source: "github" });
    for (const icon of base.icons) expect(icon.src).toStartWith("https://fontego.ai/");
    expect(base.websiteUrl).toStartWith("https://docs.fontego.ai/");
  });

  test("the remote is any server's /mcp, whose host each person gives", () => {
    expect(base.remotes).toEqual([
      expect.objectContaining({ type: "streamable-http", url: "https://{host}/mcp", variables: { host: expect.objectContaining({ isRequired: true }) } }),
    ]);
    expect(base.packages).toBeUndefined();
  });
});

describe("the entry a release publishes", () => {
  test("has the server's version, which is what /mcp says it is", () => {
    expect(VERSION).toBe(serverVersion);
    const entry = registryEntry(base, serverVersion, null);
    expect(entry.version).toBe(serverVersion);
    expect(Object.keys(entry).slice(0, 5)).toEqual(["$schema", "name", "title", "description", "version"]);
  });

  test("takes the proxy only from an npm version that names the entry", () => {
    const without = registryEntry(base, "0.9.0", { version: "0.4.0" });
    expect(without.version).toBe("0.9.0");
    expect(without.packages).toBeUndefined();
    expect(registryEntry(base, "0.9.0", null).packages).toBeUndefined();
    expect(registryEntry(base, "0.9.0", { version: "0.4.0", mcpName: "io.github.someone/fontego" }).packages).toBeUndefined();

    const withProxy = registryEntry(base, "0.9.0", { version: "0.4.0", mcpName: "ai.fontego/fontego" });
    expect(withProxy.packages).toEqual([proxyPackage("0.4.0")]);
    // Everything else is server.json's.
    const { version: _a, packages: _b, ...rest } = withProxy;
    const { version: _c, ...fixed } = base;
    expect(rest).toEqual(fixed);
  });

  test("the proxy runs `npx fontego@VERSION mcp proxy`, with this machine's sign-in or a URL and a token", () => {
    const p = proxyPackage("0.4.0") as Record<string, any>;
    expect(p).toMatchObject({ registryType: "npm", identifier: "fontego", version: "0.4.0", runtimeHint: "npx", transport: { type: "stdio" } });
    expect(p.packageArguments.map((a: { value: string }) => a.value)).toEqual(["mcp", "proxy"]);
    const env = Object.fromEntries(p.environmentVariables.map((v: { name: string }) => [v.name, v]));
    expect(Object.keys(env)).toEqual(["FONTEGO_URL", "FONTEGO_TOKEN"]);
    expect(env.FONTEGO_TOKEN.isSecret).toBe(true);
    for (const v of Object.values(env) as { isRequired: boolean }[]) expect(v.isRequired).toBe(false);
  });
});
