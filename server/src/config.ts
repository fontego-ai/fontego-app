// The server's config: an optional TOML file (FONTEGO_CONFIG) and environment variables, which win. It holds what
// the server needs to start (address, data folder, storage...) and pins any of the settings an admin could otherwise
// change while it runs (settings/): its visible name, mail, sessions.
// Nothing here names a company or a domain: every deployment brings its own.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_POLICY, type Policy } from "./policy.ts";
import { parseSetting, SETTINGS } from "./settings/definitions.ts";
import type { Pinned } from "./settings/settings.ts";

export interface Config {
  dataDir: string;
  host: string;
  port: number;
  /** Public URL clients use, e.g. https://context.example.org (for messages and links) */
  publicUrl: string;
  storage: { type: "disk" };
  identity: { type: "local" };
  policy: Policy;
  /** Settings the config sets, which win over what an admin sets (settings/settings.ts) */
  pinned: Record<string, Pinned>;
}

export const VERSION = "0.1.0";

function fromToml(path: string | undefined): Record<string, unknown> {
  if (!path) return {};
  return Bun.TOML.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

/** A value in the config file: ["smtp", "host"] is host in its [smtp] table. */
function dig(file: Record<string, unknown>, path: string[]): unknown {
  let v: unknown = file;
  for (const k of path) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
  return v;
}

/**
 * The settings the server's config pins (settings/definitions.ts lists them): a FONTEGO_* variable, or the config
 * file. A pinned value wins over what an admin sets from the web or the CLI. FONTEGO_SMTP_PASSWORD_FILE (or
 * passwordFile in [smtp]) pins the SMTP password from a file, for container secrets.
 */
function loadPinned(env: Record<string, string | undefined>, file: Record<string, unknown>): Record<string, Pinned> {
  const out: Record<string, Pinned> = {};
  for (const def of SETTINGS) {
    const fromEnv = env[def.env];
    const fromFile = dig(file, def.file);
    const [raw, from, by] =
      fromEnv !== undefined && fromEnv !== ""
        ? [fromEnv, "env" as const, def.env]
        : fromFile !== undefined && fromFile !== null && fromFile !== ""
          ? [fromFile, "file" as const, def.file.join(".")]
          : [undefined, "file" as const, ""];
    if (raw === undefined) continue;
    try {
      out[def.key] = { value: parseSetting(def, raw), from, by };
    } catch (e) {
      // Never print the value: it may be a password.
      throw new Error(`Invalid ${from === "env" ? by : `${by} in the config file`}: ${(e as Error).message}.`);
    }
  }
  const passwordFile = env.FONTEGO_SMTP_PASSWORD_FILE || dig(file, ["smtp", "passwordFile"]);
  if (passwordFile) {
    const password = readFileSync(String(passwordFile), "utf8").trim();
    if (password) out["smtp.password"] = { value: password, from: env.FONTEGO_SMTP_PASSWORD_FILE ? "env" : "file", by: env.FONTEGO_SMTP_PASSWORD_FILE ? "FONTEGO_SMTP_PASSWORD_FILE" : "smtp.passwordFile" };
  }
  return out;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const file = fromToml(env.FONTEGO_CONFIG);
  const pick = (key: string, envKey: string): unknown => env[envKey] ?? file[key];
  const policyFile = (file.policy ?? {}) as Partial<Policy>;

  const port = Number(pick("port", "FONTEGO_PORT") ?? 8740);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`Invalid port: ${pick("port", "FONTEGO_PORT")}`);
  const host = String(pick("host", "FONTEGO_HOST") ?? "127.0.0.1");
  const storage = String(pick("storage", "FONTEGO_STORAGE") ?? "disk");
  if (storage !== "disk") throw new Error(`Storage "${storage}" is not available yet; use "disk".`);
  const identity = String(pick("identity", "FONTEGO_IDENTITY") ?? "local");
  if (identity !== "local") throw new Error(`Identity "${identity}" is not available yet; use "local".`);

  const maxFileBytes = Number(env.FONTEGO_MAX_FILE_BYTES ?? policyFile.maxFileBytes ?? DEFAULT_POLICY.maxFileBytes);
  const blockSecretsRaw = env.FONTEGO_BLOCK_SECRETS ?? policyFile.blockSecrets;
  const blockSecrets = blockSecretsRaw === undefined ? DEFAULT_POLICY.blockSecrets : String(blockSecretsRaw) !== "false";

  return {
    dataDir: resolve(String(pick("dataDir", "FONTEGO_DATA_DIR") ?? "./data")),
    host,
    port,
    // Listening on every interface (0.0.0.0, as in the container) is no address to open: localhost is.
    publicUrl: String(pick("publicUrl", "FONTEGO_PUBLIC_URL") ?? `http://${["0.0.0.0", "::"].includes(host) ? "localhost" : host}:${port}`),
    storage: { type: "disk" },
    identity: { type: "local" },
    policy: { maxFileBytes, blockSecrets },
    pinned: loadPinned(env, file),
  };
}
