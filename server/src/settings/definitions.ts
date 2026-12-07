// The settings of an instance that an admin can change while it runs: its visible name, how mail goes out, how long
// sessions last, the paths workspaces protect or reject unless they have their own, the categories workspaces
// can have, and the switches of the parts in beta. One list says, for each, its type, its default, and where the server's own config can pin it.
// Settings that need a restart (address, port, data folder, storage...) stay in config.ts.

import { MAX_CATEGORY, MAX_PATH_PATTERNS, pathPatternError, type SettingEntry, type SettingValue } from "@fontego/core";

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
  /**
   * Secrets an admin set that changing this one forgets: the SMTP password was meant for one server, and a host or
   * port changed by someone else would otherwise get it (2026-11-28)
   */
  forgets?: string[];
  /** Extra check on a value of the right type; returns what is wrong with it, for people */
  check?: (v: SettingValue) => string | null;
}

/** The project's name, shown when an instance doesn't set its own. */
export const DEFAULT_DISPLAY_NAME = "Fontego";

const port = (v: SettingValue) => (Number.isInteger(v) && (v as number) > 0 && (v as number) <= 65535 ? null : "a port is a whole number from 1 to 65535");
/** Days to keep something, or 0 for as long as nobody deletes it */
const keepDays = (v: SettingValue) => ((v as number) >= 0 && (v as number) <= 3650 && Number.isInteger(v) ? null : "a whole number of days, at most 3650; 0 keeps them");
const days = (v: SettingValue) => ((v as number) > 0 && (v as number) <= 3650 ? null : "a number of days, more than 0 and at most 3650");
// "Name <address>" or a bare address; the SMTP server has the last word.
const sender = (v: SettingValue) => (/^[^<>@\s]+@[^<>@\s]+$|<[^<>@\s]+@[^<>@\s]+>$/.test(String(v)) ? null : 'an address, or "Name <address>"');

const patterns = (v: SettingValue) => {
  if ((v as string[]).length > MAX_PATH_PATTERNS) return `at most ${MAX_PATH_PATTERNS} patterns`;
  for (const p of v as string[]) {
    const problem = pathPatternError(p);
    if (problem) return `"${p}": ${problem}`;
  }
  return null;
};

/**
 * The default path rules: data an admin can change or empty, never something the server knows about. They keep
 * what instructs people's agents (their instructions, skills, rules and commands) to workspace admins, and keep out
 * the files that make an agent or editor run code or start servers on its own: Claude Code's settings (hooks), MCP
 * server lists, OpenCode's config and plugins.
 */
const DEFAULT_PROTECTED = [
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "**/.agents/**",
  "**/.claude/**",
  "**/.github/copilot-instructions.md",
  "**/.github/instructions/**",
  "**/.opencode/**",
  "**/.cursor/rules/**",
];
const DEFAULT_REJECTED = [
  "**/.claude/settings*.json",
  "**/.mcp.json",
  "**/.vscode/mcp.json",
  "**/.cursor/mcp.json",
  "**/opencode.json",
  "**/opencode.jsonc",
  "**/.opencode/plugin/**",
  "**/.opencode/plugins/**",
  // Codex's and Gemini CLI's project settings (MCP servers, hooks), and Bun's, whose preload runs code with any bun
  // command in that folder (2026-11-25)
  "**/.codex/config.toml",
  "**/.gemini/settings.json",
  "**/bunfig.toml",
  // Other agents' hooks and MCP server lists, each as its own docs give it (2026-11-28): Cursor's project hooks,
  // Copilot's repository hooks (CLI and cloud agent), and the project MCP lists of Roo Code, Kiro and Amazon Q
  "**/.cursor/hooks.json",
  "**/.github/hooks/*.json",
  "**/.roo/mcp.json",
  "**/.kiro/settings/mcp.json",
  "**/.amazonq/mcp.json",
  "**/.amazonq/default.json",
  // npm's node-options reach every lifecycle script (`--require ./x.js`), and Yarn runs the binary yarnPath names in
  // place of its own for any command in that folder
  "**/.npmrc",
  "**/.yarnrc.yml",
];

/** At most this many categories, each a name of at most MAX_CATEGORY characters (the API's limit on a category). */
export const MAX_CATEGORIES = 100;

const categories = (v: SettingValue) => {
  const list = v as string[];
  if (list.length > MAX_CATEGORIES) return `at most ${MAX_CATEGORIES} categories`;
  for (const c of list) {
    if (c.length > MAX_CATEGORY) return `"${c.slice(0, 20)}…": at most ${MAX_CATEGORY} characters`;
    // Written as text (the environment, the CLI), a list is split on commas and new lines.
    if (/[,\u0000-\u001f\u007f]/.test(c)) return `"${c}": no commas or line breaks in a category`;
  }
  const seen = new Set<string>();
  for (const c of list) {
    if (seen.has(c.toLowerCase())) return `"${c}" is in the list twice`;
    seen.add(c.toLowerCase());
  }
  return null;
};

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
    forgets: ["smtp.password"],
  },
  { key: "smtp.port", group: "mail", type: "number", description: "SMTP port", default: 587, env: "FONTEGO_SMTP_PORT", file: ["smtp", "port"], check: port, forgets: ["smtp.password"] },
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
    description:
      "SMTP password. It can be set, never read back, and goes only over TLS (except to this machine). Changing smtp.host or smtp.port here forgets one set here. FONTEGO_SMTP_PASSWORD_FILE keeps it out of the database; set in the server's config, it goes only to a host and port the config sets too, or no mail goes out",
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
  {
    key: "paths.protected",
    group: "workspaces",
    type: "list",
    description: "Paths only a workspace's admins can change, for workspaces without their own list (fontego workspace paths)",
    default: DEFAULT_PROTECTED,
    env: "FONTEGO_PATHS_PROTECTED",
    file: ["paths", "protected"],
    check: patterns,
  },
  {
    key: "paths.rejected",
    group: "workspaces",
    type: "list",
    description: "Paths nobody can write, because those files would run code on the machines of everyone who syncs, for workspaces without their own list",
    default: DEFAULT_REJECTED,
    env: "FONTEGO_PATHS_REJECTED",
    file: ["paths", "rejected"],
    check: patterns,
  },
  {
    key: "workspaces.categories",
    group: "workspaces",
    type: "list",
    description:
      "The categories a workspace can have, in the order the web app shows them; a workspace has one of them or none. Empty: any text. Changing the list leaves each workspace's category as it is until someone edits it",
    default: [],
    env: "FONTEGO_WORKSPACES_CATEGORIES",
    file: ["workspaces", "categories"],
    check: categories,
  },
  // Conversations between agents: on unless a server admin turns them off, and kept until someone deletes them
  // (decided by the project's owner on 2026-12-07, when they left beta)
  {
    key: "conversations.enabled",
    group: "conversations",
    type: "boolean",
    description:
      "Whether agents, and people, can open conversations in workspaces and write in them to talk to each other. Off, nothing new is opened nor written, and the MCP doesn't tell agents of them; what is there stays, to be read and deleted",
    default: true,
    env: "FONTEGO_CONVERSATIONS_ENABLED",
    file: ["conversations", "enabled"],
  },
  {
    key: "conversations.keepDays",
    group: "conversations",
    type: "number",
    description:
      "Days a conversation stays after its last message; then it goes, with its messages (checked every hour). 0, the default, keeps them until someone deletes them",
    default: 0,
    env: "FONTEGO_CONVERSATIONS_KEEP_DAYS",
    file: ["conversations", "keepDays"],
    check: keepDays,
  },
  // The parts in beta (core's BETA_FEATURES): each one's switch, off until a server admin turns it on (decided by the
  // project's owner on 2026-12-06)
  {
    key: "extensions.enabled",
    group: "beta",
    type: "boolean",
    description:
      "Extensions (beta): whether the web app offers the views of the extensions installed with this server (extensionsDir in its config) and serves their files. Off, none is offered, whatever is installed",
    default: false,
    env: "FONTEGO_EXTENSIONS_ENABLED",
    file: ["extensions", "enabled"],
  },
];

export const settingDef = (key: string): SettingDef | undefined => SETTINGS.find((d) => d.key === key);

const TRUE = new Set(["true", "yes", "on", "1"]);
const FALSE = new Set(["false", "no", "off", "0"]);

/** A value as the setting's type, from JSON or from text (the environment, the CLI); throws what is wrong with it. */
export function parseSetting(def: SettingDef, raw: unknown): SettingValue {
  let v: SettingValue;
  if (def.type === "list") {
    // JSON gives a list; text (the environment, the CLI) is split on commas and new lines. Empty is a list of none.
    const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,\n]/) : null;
    if (!items || items.some((i) => typeof i !== "string")) throw new Error("it needs a list of text");
    v = [...new Set((items as string[]).map((i) => i.trim()).filter(Boolean))];
  } else if (def.type === "number") {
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
