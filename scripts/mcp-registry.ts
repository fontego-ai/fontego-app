// Fontego's entry in the official MCP Registry (registry.modelcontextprotocol.io): `ai.fontego/fontego`, every Fontego
// server's MCP at https://{host}/mcp. server.json holds what stays the same from one release to the next, so it has no
// version; this script writes the entry a release publishes:
//
//   bun scripts/mcp-registry.ts [--out FILE]
//
// Its version is the server's (server/package.json), which is what /mcp says it is (`serverInfo.version`). The entry
// also lists the stdio proxy, `npx fontego mcp proxy`, once npm's latest `fontego` names this entry (`mcpName` in its
// package.json, fontego-cli's scripts/build.ts): the registry checks that before it lists a package, and the CLI
// reaches npm on its own schedule.
//
// The release workflow (.github/workflows/image.yml, job `registry`) publishes it with mcp-publisher, signed with the
// key whose public half is a TXT record on fontego.ai. It reads nothing but server.json, server/package.json and npm.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
export const NPM_PACKAGE = "fontego";

/** What the registry needs to know of an npm version of the CLI: its version and the entry it names, if any */
export interface NpmVersion {
  version: string;
  mcpName?: string;
}

export interface Entry {
  name: string;
  version?: string;
  packages?: unknown[];
  [field: string]: unknown;
}

/** The stdio proxy as the registry lists a package: run as `npx fontego@VERSION mcp proxy` */
export function proxyPackage(version: string) {
  return {
    registryType: "npm",
    registryBaseUrl: "https://registry.npmjs.org",
    identifier: NPM_PACKAGE,
    version,
    runtimeHint: "npx",
    transport: { type: "stdio" },
    packageArguments: [
      { type: "positional", value: "mcp" },
      { type: "positional", value: "proxy" },
    ],
    environmentVariables: [
      {
        name: "FONTEGO_URL",
        description:
          "Your Fontego server's address, such as https://fontego.example.com, with FONTEGO_TOKEN. Leave both out to use this computer's sign-in (fontego login).",
        format: "string",
        isRequired: false,
      },
      {
        name: "FONTEGO_TOKEN",
        description: "A personal token of yours on that server (fontego account tokens create), for FONTEGO_URL.",
        format: "string",
        isRequired: false,
        isSecret: true,
      },
    ],
  };
}

/**
 * The entry for a release: server.json with the server's version after its description, where the registry's own
 * examples have it, and the proxy when npm's latest `fontego` names this entry.
 */
export function registryEntry(base: Entry, serverVersion: string, npmLatest: NpmVersion | null): Entry {
  const entry = {} as Entry;
  for (const [k, v] of Object.entries(base)) {
    if (k === "version" || k === "packages") continue;
    entry[k] = v;
    if (k === "description") entry.version = serverVersion;
  }
  entry.version ??= serverVersion;
  if (npmLatest && npmLatest.mcpName === base.name) entry.packages = [proxyPackage(npmLatest.version)];
  return entry;
}

/** npm's latest `fontego`, or null when npm doesn't answer it (then the entry has no package, and says why) */
async function npmLatest(): Promise<NpmVersion | null> {
  const res = await fetch(`https://registry.npmjs.org/${NPM_PACKAGE}/latest`, { headers: { accept: "application/json" } });
  if (!res.ok) {
    console.error(`npm answered ${res.status} for ${NPM_PACKAGE}@latest: the entry goes without the stdio proxy.`);
    return null;
  }
  const pkg = (await res.json()) as { version?: unknown; mcpName?: unknown };
  if (typeof pkg.version !== "string") return null;
  return { version: pkg.version, ...(typeof pkg.mcpName === "string" ? { mcpName: pkg.mcpName } : {}) };
}

if (import.meta.main) {
  const outAt = process.argv.indexOf("--out");
  const out = outAt > 0 ? process.argv[outAt + 1] : undefined;
  if (outAt > 0 && !out) throw new Error("usage: bun scripts/mcp-registry.ts [--out FILE]");
  const base = JSON.parse(readFileSync(join(ROOT, "server.json"), "utf8")) as Entry;
  const serverVersion = (JSON.parse(readFileSync(join(ROOT, "server/package.json"), "utf8")) as { version: string }).version;
  const latest = await npmLatest();
  const entry = registryEntry(base, serverVersion, latest);
  if (latest && !entry.packages) {
    console.error(`npm's ${NPM_PACKAGE}@${latest.version} doesn't name ${base.name} (mcpName): the entry goes without the stdio proxy.`);
  }
  const text = `${JSON.stringify(entry, null, 2)}\n`;
  if (out) writeFileSync(out, text);
  else process.stdout.write(text);
}
