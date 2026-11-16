// Settings come from an optional TOML file (WS_CONFIG) and environment variables, which win.
// Nothing here names a company, a domain or a brand: every deployment brings its own.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_POLICY, type Policy } from "./policy.ts";

export interface Config {
  dataDir: string;
  host: string;
  port: number;
  /** Public URL clients use, e.g. https://context.example.org (for messages and links) */
  publicUrl: string;
  /** Name shown to people; empty means a neutral default */
  displayName: string;
  storage: { type: "disk" };
  identity: { type: "local" };
  policy: Policy;
}

export const VERSION = "0.1.0";

function fromToml(path: string | undefined): Record<string, unknown> {
  if (!path) return {};
  return Bun.TOML.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const file = fromToml(env.WS_CONFIG);
  const pick = (key: string, envKey: string): unknown => env[envKey] ?? file[key];
  const policyFile = (file.policy ?? {}) as Partial<Policy>;

  const port = Number(pick("port", "WS_PORT") ?? 8740);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`Invalid port: ${pick("port", "WS_PORT")}`);
  const host = String(pick("host", "WS_HOST") ?? "127.0.0.1");
  const storage = String(pick("storage", "WS_STORAGE") ?? "disk");
  if (storage !== "disk") throw new Error(`Storage "${storage}" is not available yet; use "disk".`);
  const identity = String(pick("identity", "WS_IDENTITY") ?? "local");
  if (identity !== "local") throw new Error(`Identity "${identity}" is not available yet; use "local".`);

  const maxFileBytes = Number(env.WS_MAX_FILE_BYTES ?? policyFile.maxFileBytes ?? DEFAULT_POLICY.maxFileBytes);
  const blockSecretsRaw = env.WS_BLOCK_SECRETS ?? policyFile.blockSecrets;
  const blockSecrets = blockSecretsRaw === undefined ? DEFAULT_POLICY.blockSecrets : String(blockSecretsRaw) !== "false";

  return {
    dataDir: resolve(String(pick("dataDir", "WS_DATA_DIR") ?? "./data")),
    host,
    port,
    publicUrl: String(pick("publicUrl", "WS_PUBLIC_URL") ?? `http://${host}:${port}`),
    displayName: String(pick("displayName", "WS_DISPLAY_NAME") ?? ""),
    storage: { type: "disk" },
    identity: { type: "local" },
    policy: { maxFileBytes, blockSecrets },
  };
}
