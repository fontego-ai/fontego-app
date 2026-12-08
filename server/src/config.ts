// The server's config: an optional TOML file (FONTEGO_CONFIG) and environment variables, which win. It holds what
// the server needs to start (address, data folder, public URL, storage, identity...) and pins any of the settings an
// admin could otherwise change while it runs (settings/): its visible name, mail, sessions. Its [init] table says
// what `fontego-server init` sets up the first time (install/init.ts), so one file describes a whole install.
// Nothing here names a company or a domain: every deployment brings its own.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_POLICY, type Policy } from "./policy.ts";
import { parseSetting, SETTINGS } from "./settings/definitions.ts";
import type { Pinned } from "./settings/settings.ts";

/**
 * Where workspaces keep their files and history (storage/). Only "disk" for now. A table in the config file
 * (`[storage]` with `type`), so the adapters to come bring their own keys: "s3" its bucket and endpoint.
 */
export type StorageConfig = { type: "disk" };
/** How people prove who they are (identity.ts). Only "local" accounts for now; "oidc" will bring its issuer. */
export type IdentityConfig = { type: "local" };

/** How the server learns that backups run: a file the backup job touches when it succeeds (install/doctor.ts). */
export interface BackupConfig {
  stamp: string;
  maxAgeHours: number;
}

export interface Config {
  dataDir: string;
  host: string;
  port: number;
  /** Public URL clients use, e.g. https://context.example.org (for messages and links) */
  publicUrl: string;
  /**
   * In Docker, where the machine publishes the server's port (`FONTEGO_BIND`, which compose.yaml passes into the
   * container: "127.0.0.1:8740"); null elsewhere. Only doctor reads it: from inside a container, 127.0.0.1 is the
   * container, so a public URL on the machine's loopback can't be fetched, only compared with this.
   */
  published: string | null;
  storage: StorageConfig;
  identity: IdentityConfig;
  policy: Policy;
  /** This instance's own templates for new workspaces, one folder each, besides those that ship with the server */
  templatesDir: string | null;
  /**
   * This instance's extensions, one folder each (extensions/): views the web app shows in a sandboxed frame. The
   * server only serves their files (/x/<id>/...); it never runs their code.
   */
  extensionsDir: string | null;
  backups: BackupConfig | null;
  /**
   * The request header that carries the caller's address, set by the proxy in front (`cf-connecting-ip` behind a
   * Cloudflare Tunnel, `x-real-ip` behind nginx). Null: the address of the connection. Only set it when every request
   * comes through that proxy, since anyone else can write the header; without it, behind a proxy, every caller has
   * the proxy's address, and the limit of failed sign-ins per address turns into one limit for everybody.
   */
  clientIpHeader: string | null;
  /**
   * Whether a Git import through the API may reach private addresses (loopback, the local network, link-local, a
   * VPN's range). Off by default, so a server admin can't use the server to reach what sits next to it.
   */
  importPrivateNetworks: boolean;
  /**
   * The first run: the [init] table of the config file, with the FONTEGO_INIT_* variables over it (INIT_VARIABLES).
   * `fontego-server init` sets it up when no option says otherwise, and the server does it when it starts while its
   * first admin hasn't chosen a password (install/init.ts, firstRunAtStart).
   */
  init: Record<string, unknown>;
  /** Settings the config sets, which win over what an admin sets (settings/settings.ts) */
  pinned: Record<string, Pinned>;
}

const ADAPTERS = {
  storage: { available: ["disk"], planned: ["s3"] },
  identity: { available: ["local"], planned: ["oidc"] },
} as const;

/** The adapter a config picks: `storage = "disk"`, or `[storage]` with `type = "disk"`, or FONTEGO_STORAGE. */
function adapter(what: keyof typeof ADAPTERS, raw: unknown): string {
  const type = raw && typeof raw === "object" ? (raw as Record<string, unknown>).type : raw;
  const { available, planned } = ADAPTERS[what];
  const name = what === "storage" ? "Storage" : "Identity";
  if (type === undefined || type === null || type === "") return available[0];
  const t = String(type);
  if ((available as readonly string[]).includes(t)) return t;
  if ((planned as readonly string[]).includes(t)) throw new Error(`${name} "${t}" is not available yet; use "${available.join('" or "')}".`);
  throw new Error(`Unknown ${what} "${t}"; use "${available.join('" or "')}".`);
}

export const VERSION = "0.4.0";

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

/**
 * A variable for each key of [init] but `token`, so a platform that only takes variables (the stores that install an
 * app in one click, with no terminal) can describe the whole first run. Each wins over its key in the file, as every
 * FONTEGO_* variable does. A token has none: the server's first run at start never prints one in its log.
 */
export const INIT_VARIABLES: ReadonlyArray<{ key: readonly [string] | readonly ["workspace", string]; env: string; boolean?: true }> = [
  { key: ["admin"], env: "FONTEGO_INIT_ADMIN" },
  { key: ["adminName"], env: "FONTEGO_INIT_ADMIN_NAME" },
  { key: ["displayName"], env: "FONTEGO_INIT_DISPLAY_NAME" },
  { key: ["workspace", "slug"], env: "FONTEGO_INIT_WORKSPACE" },
  { key: ["workspace", "name"], env: "FONTEGO_INIT_WORKSPACE_NAME" },
  { key: ["workspace", "description"], env: "FONTEGO_INIT_WORKSPACE_DESCRIPTION" },
  { key: ["workspace", "category"], env: "FONTEGO_INIT_WORKSPACE_CATEGORY" },
  { key: ["workspace", "icon"], env: "FONTEGO_INIT_WORKSPACE_ICON" },
  { key: ["workspace", "tags"], env: "FONTEGO_INIT_WORKSPACE_TAGS" },
  { key: ["workspace", "template"], env: "FONTEGO_INIT_WORKSPACE_TEMPLATE" },
  { key: ["workspace", "from"], env: "FONTEGO_INIT_WORKSPACE_FROM" },
  { key: ["workspace", "git"], env: "FONTEGO_INIT_WORKSPACE_GIT" },
  { key: ["workspace", "branch"], env: "FONTEGO_INIT_WORKSPACE_BRANCH" },
  { key: ["workspace", "history"], env: "FONTEGO_INIT_WORKSPACE_HISTORY", boolean: true },
];

/** The [init] table as the first run reads it: the file's, with each FONTEGO_INIT_* variable that has a value over it. */
function initTable(env: Record<string, string | undefined>, file: Record<string, unknown>): Record<string, unknown> {
  const fromFile = file.init && typeof file.init === "object" ? (file.init as Record<string, unknown>) : {};
  const table: Record<string, unknown> = { ...fromFile };
  if (fromFile.workspace && typeof fromFile.workspace === "object") table.workspace = { ...(fromFile.workspace as Record<string, unknown>) };
  for (const v of INIT_VARIABLES) {
    // Empty is unset: compose.yaml passes each one through as ${FONTEGO_INIT_ADMIN:-}
    const raw = env[v.env]?.trim();
    if (!raw) continue;
    let value: unknown = raw;
    if (v.boolean) {
      const t = raw.toLowerCase();
      if (["true", "yes", "on", "1"].includes(t)) value = true;
      else if (["false", "no", "off", "0"].includes(t)) value = false;
      else throw new Error(`Invalid ${v.env}: it needs true or false.`);
    }
    if (v.key.length === 1) table[v.key[0]] = value;
    else {
      if (table.workspace !== undefined && (typeof table.workspace !== "object" || table.workspace === null)) {
        throw new Error(`${v.env} goes in the table [init.workspace], but the config file's workspace in [init] isn't one.`);
      }
      table.workspace = { ...((table.workspace as Record<string, unknown>) ?? {}), [v.key[1]]: value };
    }
  }
  return table;
}

/**
 * Why an address can't be the public URL, or null. The web app, the API (/v1), the MCP (/mcp), its metadata
 * (/.well-known/) and every link the server makes hang from the root of the address, and OAuth's issuer is its origin:
 * a path, a query or a fragment would make all of them wrong.
 */
export function publicUrlProblem(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `"${url}" isn't a URL`;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "it must be an https:// (or http://) address";
  if (u.username || u.password) return "it can't carry a user name or a password";
  if (u.pathname !== "/") return `it has a path (${u.pathname}), and Fontego can't be served under one`;
  if (u.search || url.includes("?")) return "it has a query (?)";
  if (u.hash || url.includes("#")) return "it has a fragment (#)";
  return null;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const file = fromToml(env.FONTEGO_CONFIG);
  const pick = (key: string, envKey: string): unknown => env[envKey] ?? file[key];
  const policyFile = (file.policy ?? {}) as Partial<Policy>;

  const port = Number(pick("port", "FONTEGO_PORT") ?? 8740);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`Invalid port: ${pick("port", "FONTEGO_PORT")}`);
  const host = String(pick("host", "FONTEGO_HOST") ?? "127.0.0.1");
  adapter("storage", pick("storage", "FONTEGO_STORAGE"));
  adapter("identity", pick("identity", "FONTEGO_IDENTITY"));

  const backupFile = (file.backups ?? {}) as Record<string, unknown>;
  const stamp = env.FONTEGO_BACKUP_STAMP || backupFile.stamp;
  const maxAgeHours = Number(env.FONTEGO_BACKUP_MAX_AGE_HOURS ?? backupFile.maxAgeHours ?? 36);
  if (!(maxAgeHours > 0)) throw new Error(`Invalid FONTEGO_BACKUP_MAX_AGE_HOURS (or maxAgeHours in [backups]): a number of hours, more than 0.`);
  const templatesDir = pick("templatesDir", "FONTEGO_TEMPLATES_DIR");
  const extensionsDir = pick("extensionsDir", "FONTEGO_EXTENSIONS_DIR");
  const clientIpHeader = String(pick("clientIpHeader", "FONTEGO_CLIENT_IP_HEADER") ?? "").trim().toLowerCase();
  if (clientIpHeader && !/^[a-z0-9-]+$/.test(clientIpHeader)) throw new Error(`Invalid FONTEGO_CLIENT_IP_HEADER (or clientIpHeader): a header name, like cf-connecting-ip.`);
  const importFile = (file.import ?? {}) as Record<string, unknown>;
  const importPrivate = env.FONTEGO_IMPORT_PRIVATE_NETWORKS ?? importFile.privateNetworks;

  // Without one set, the address a hosting platform gives the service: Render's (its Blueprint can't name a service's
  // own address in a variable), then where the server listens.
  const platformUrl = env.RENDER_EXTERNAL_URL?.trim() || undefined;
  const publicUrl = String(
    pick("publicUrl", "FONTEGO_PUBLIC_URL") ?? platformUrl ?? `http://${["0.0.0.0", "::"].includes(host) ? "localhost" : host}:${port}`,
  );
  const publicProblem = publicUrlProblem(publicUrl);
  if (publicProblem) {
    throw new Error(
      `Invalid FONTEGO_PUBLIC_URL (or publicUrl): ${publicProblem}. Fontego is served at the root of its address: give only the scheme, the host and maybe the port, like https://fontego.example.org.`,
    );
  }

  const maxFileBytes = Number(env.FONTEGO_MAX_FILE_BYTES ?? policyFile.maxFileBytes ?? DEFAULT_POLICY.maxFileBytes);
  const blockSecretsRaw = env.FONTEGO_BLOCK_SECRETS ?? policyFile.blockSecrets;
  const blockSecrets = blockSecretsRaw === undefined ? DEFAULT_POLICY.blockSecrets : String(blockSecretsRaw) !== "false";

  return {
    dataDir: resolve(String(pick("dataDir", "FONTEGO_DATA_DIR") ?? "./data")),
    host,
    port,
    // Listening on every interface (0.0.0.0, as in the container) is no address to open: localhost is.
    publicUrl,
    published: env.FONTEGO_BIND?.trim() || null,
    storage: { type: "disk" },
    identity: { type: "local" },
    policy: { maxFileBytes, blockSecrets },
    templatesDir: templatesDir ? resolve(String(templatesDir)) : null,
    extensionsDir: extensionsDir ? resolve(String(extensionsDir)) : null,
    backups: stamp ? { stamp: resolve(String(stamp)), maxAgeHours } : null,
    clientIpHeader: clientIpHeader || null,
    importPrivateNetworks: importPrivate !== undefined && String(importPrivate) === "true",
    init: initTable(env, file),
    pinned: loadPinned(env, file),
  };
}
