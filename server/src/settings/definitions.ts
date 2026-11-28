// The settings of an instance that an admin can change while it runs: its visible name, how mail goes out, how long
// sessions last. One list says, for each, its type, its default, and where the server's own config can pin it.
// Settings that need a restart (address, port, data folder, storage...) stay in config.ts.

import type { SettingEntry, SettingValue } from "@fontego/core";

export interface SettingDef {
  key: string;
  group: SettingEntry["group"];
  type: SettingEntry["type"];
  description: string;
  default: SettingValue | null;
  /** The environment variable that pins it */
  env: string;
  /** Where it goes in the config file: ["smtp", "host"] is host in the [smtp] table */
  file: string[];
  /** Can be set, never read back */
  secret?: boolean;
  /** Extra check on a value of the right type; returns what is wrong with it, for people */
  check?: (v: SettingValue) => string | null;
}

/** The project's name, shown when an instance doesn't set its own. */
export const DEFAULT_DISPLAY_NAME = "Fontego";

const port = (v: SettingValue) => (Number.isInteger(v) && (v as number) > 0 && (v as number) <= 65535 ? null : "a port is a whole number from 1 to 65535");
const days = (v: SettingValue) => ((v as number) > 0 && (v as number) <= 3650 ? null : "a number of days, more than 0 and at most 3650");
// "Name <address>" or a bare address; the SMTP server has the last word.
const sender = (v: SettingValue) => (/^[^<>@\s]+@[^<>@\s]+$|<[^<>@\s]+@[^<>@\s]+>$/.test(String(v)) ? null : 'an address, or "Name <address>"');

const sessions = (kind: "web" | "cli", what: "idle" | "max"): SettingDef => ({
  key: `sessions.${kind}.${what}Days`,
  group: "sessions",
  type: "number",
  description:
    `${kind === "web" ? "Browser" : "CLI"} sessions: ` +
    (what === "idle"
      ? "days unused before they end (applies at once to open sessions)"
      : "days at most from when they open (lowering it shortens open sessions too)"),
  // Decided by the project's owner on 2026-11-16: 30 days unused, 90 at most, for the web and the CLI.
  default: what === "idle" ? 30 : 90,
  env: `FONTEGO_SESSIONS_${kind.toUpperCase()}_${what.toUpperCase()}_DAYS`,
  file: ["sessions", kind, `${what}Days`],
  check: days,
});

export const SETTINGS: SettingDef[] = [
  {
    key: "displayName",
    group: "general",
    type: "string",
    description: "Name people see in the web app and in mail",
    default: DEFAULT_DISPLAY_NAME,
    env: "FONTEGO_DISPLAY_NAME",
    file: ["displayName"],
  },
  {
    key: "smtp.host",
    group: "mail",
    type: "string",
    description: "SMTP server. Without one, mail waits for an admin to pass it on",
    default: null,
    env: "FONTEGO_SMTP_HOST",
    file: ["smtp", "host"],
  },
  { key: "smtp.port", group: "mail", type: "number", description: "SMTP port", default: 587, env: "FONTEGO_SMTP_PORT", file: ["smtp", "port"], check: port },
  {
    key: "smtp.secure",
    group: "mail",
    type: "boolean",
    description: "TLS from the start; otherwise STARTTLS when the server offers it. Unset: on for port 465",
    default: null,
    env: "FONTEGO_SMTP_SECURE",
    file: ["smtp", "secure"],
  },
  { key: "smtp.user", group: "mail", type: "string", description: "SMTP user, if the server asks for one", default: null, env: "FONTEGO_SMTP_USER", file: ["smtp", "user"] },
  {
    key: "smtp.password",
    group: "mail",
    type: "string",
    description: "SMTP password. It can be set, never read back. FONTEGO_SMTP_PASSWORD_FILE keeps it out of the database",
    default: null,
    env: "FONTEGO_SMTP_PASSWORD",
    file: ["smtp", "password"],
    secret: true,
  },
  {
    key: "smtp.from",
    group: "mail",
    type: "string",
    description: 'Sender of every message: an address, or "Name <address>"',
    default: null,
    env: "FONTEGO_SMTP_FROM",
    file: ["smtp", "from"],
    check: sender,
  },
  sessions("web", "idle"),
  sessions("web", "max"),
  sessions("cli", "idle"),
  sessions("cli", "max"),
];

export const settingDef = (key: string): SettingDef | undefined => SETTINGS.find((d) => d.key === key);

const TRUE = new Set(["true", "yes", "on", "1"]);
const FALSE = new Set(["false", "no", "off", "0"]);

/** A value as the setting's type, from JSON or from text (the environment, the CLI); throws what is wrong with it. */
export function parseSetting(def: SettingDef, raw: unknown): SettingValue {
  let v: SettingValue;
  if (def.type === "number") {
    v = typeof raw === "number" ? raw : Number(String(raw).trim());
    if (String(raw).trim() === "" || !Number.isFinite(v)) throw new Error("it needs a number");
  } else if (def.type === "boolean") {
    const t = String(raw).trim().toLowerCase();
    if (typeof raw === "boolean") v = raw;
    else if (TRUE.has(t)) v = true;
    else if (FALSE.has(t)) v = false;
    else throw new Error("it needs true or false");
  } else {
    if (typeof raw !== "string" && typeof raw !== "number") throw new Error("it needs text");
    // A secret is kept exactly as given: spaces can be part of a password.
    v = def.secret ? String(raw) : String(raw).trim();
    if (v === "") throw new Error("it can't be empty (to unset it, reset it)");
  }
  const problem = def.check?.(v);
  if (problem) throw new Error(problem);
  return v;
}
