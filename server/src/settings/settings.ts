// The instance's settings, in layers (decided by the project's owner on 2026-11-17). Each value comes from the first
// place that has it:
//
//   1. the server's own config (FONTEGO_* variables or the config file): for installs nobody clicks through, and for
//      secrets kept out of the database. It wins, and the admin pages show it as pinned;
//   2. what a server admin set from the web or the CLI, kept in the database and in effect at once;
//   3. the default.
//
// The SMTP password can be set from the web and the CLI, never read back. Whoever has the database file has it, as
// with any self-hosted app that keeps its mail settings; FONTEGO_SMTP_PASSWORD_FILE keeps it out of the database.

import type { Database } from "bun:sqlite";
import type { SettingEntry, SettingValue } from "@fontego/core";
import type { Users } from "../accounts/users.ts";
import { now } from "../db/database.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import type { MailSettingsSource, SmtpSettings } from "../mail/settings.ts";
import type { PolicySource, SessionPolicies } from "../sessions/policies.ts";
import { DEFAULT_DISPLAY_NAME, parseSetting, settingDef, SETTINGS, type SettingDef } from "./definitions.ts";

/** A value the server's config sets: from an environment variable, or from the config file. */
export interface Pinned {
  value: SettingValue;
  from: "env" | "file";
  /** The variable's name, or the key in the config file */
  by: string;
}

interface Stored {
  value: SettingValue;
  updatedAt: string;
  updatedBy: number | null;
}

const SOURCE_TEXT = { env: "the environment", file: "the config file", admin: "the admin settings" } as const;

export class Settings {
  private readonly stored = new Map<string, Stored>();

  constructor(
    private readonly db: Database,
    private readonly pinned: Record<string, Pinned>,
    private readonly users: Users,
  ) {
    this.fresh();
  }

  /** The version of the database this read last; SQLite changes it when another connection writes. */
  private version = -1;

  /**
   * Reads the settings again if another process changed the database since (`fontego-server init` while the server
   * runs, for example), so what it set applies at once. A cheap check on every read.
   */
  private fresh() {
    const { data_version } = this.db.query("PRAGMA data_version").get() as { data_version: number };
    if (data_version === this.version) return;
    this.version = data_version;
    this.stored.clear();
    const rows = this.db.query("SELECT key, value, updated_at, updated_by FROM settings").all() as Array<{ key: string; value: string; updated_at: string; updated_by: number | null }>;
    for (const r of rows) {
      const def = settingDef(r.key);
      if (!def) continue; // a setting this version no longer has
      try {
        this.stored.set(r.key, { value: parseSetting(def, JSON.parse(r.value)), updatedAt: r.updated_at, updatedBy: r.updated_by });
      } catch {
        // A value that no longer passes its check is ignored: the default applies until an admin sets it again.
      }
    }
  }

  /** The value in effect: pinned, else set by an admin, else the default. */
  get(key: string): SettingValue | null {
    this.fresh();
    return this.pinned[key]?.value ?? this.stored.get(key)?.value ?? settingDef(key)?.default ?? null;
  }

  /** Whether the server's config pins a setting, and where: an admin can't change it then. */
  pinnedBy(key: string): Pinned | null {
    return this.pinned[key] ?? null;
  }

  displayName(): string {
    return String(this.get("displayName") ?? DEFAULT_DISPLAY_NAME);
  }

  list(): SettingEntry[] {
    return SETTINGS.map((d) => this.entry(d));
  }

  /** One setting as the API shows it; 404 if there is no such setting. */
  describe(key: string): SettingEntry {
    return this.entry(this.def(key));
  }

  /** Sets a value from an admin; refused when the server's config pins it. */
  set(key: string, raw: unknown, by: number): SettingEntry {
    const def = this.def(key);
    const pin = this.pinned[key];
    if (pin) {
      throw new ApiError(
        409,
        "pinned",
        `${key} is set in ${pin.from === "env" ? `the environment (${pin.by})` : `the config file (${pin.by})`}, which wins over what is set here.`,
        "Change it there and restart the server, or take it out there to manage it from here.",
      );
    }
    let value: SettingValue;
    try {
      value = parseSetting(def, raw);
    } catch (e) {
      // Never echo the value back: it may be a password.
      throw badRequest("invalid_value", `${key}: ${(e as Error).message}.`, `See what it takes with \`fontego admin settings get ${key}\`.`);
    }
    const at = now();
    const before = this.get(key);
    this.db.transaction(() => {
      this.db
        .query("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by")
        .run(key, JSON.stringify(value), at, by);
      if (JSON.stringify(before) !== JSON.stringify(value)) this.forget(def);
    })();
    this.stored.set(key, { value, updatedAt: at, updatedBy: by });
    return this.entry(def);
  }

  /** Forgets what an admin set: the config's value or the default applies again. */
  reset(key: string): SettingEntry {
    const def = this.def(key);
    const before = this.get(key);
    this.db.transaction(() => {
      this.db.query("DELETE FROM settings WHERE key = ?").run(key);
      this.stored.delete(key);
      if (JSON.stringify(before) !== JSON.stringify(this.get(key))) this.forget(def);
    })();
    return this.entry(def);
  }

  /** The secrets an admin set that a change of `def` takes away (SettingDef.forgets) */
  private forget(def: SettingDef) {
    for (const k of def.forgets ?? []) {
      this.db.query("DELETE FROM settings WHERE key = ?").run(k);
      this.stored.delete(k);
    }
  }

  /** What the mailer reads on every message. */
  readonly mail: MailSettingsSource = {
    current: () => this.smtp().settings,
    problem: () => this.smtp().problem,
    source: () => {
      this.fresh();
      const keys = SETTINGS.filter((d) => d.group === "mail").map((d) => d.key);
      const from = new Set(keys.flatMap((k) => (this.pinned[k] ? [this.pinned[k]!.from] : this.stored.has(k) ? ["admin" as const] : [])));
      const text = (["env", "file", "admin"] as const).filter((f) => from.has(f)).map((f) => SOURCE_TEXT[f]);
      return text.length ? text.join(" and ") : "nothing is set";
    },
  };

  /** What sessions read every time they check how long they last. */
  readonly policies: PolicySource = {
    current: (): SessionPolicies => {
      const days = (k: string) => Number(this.get(k));
      return {
        web: { idleDays: days("sessions.web.idleDays"), maxDays: days("sessions.web.maxDays") },
        cli: { idleDays: days("sessions.cli.idleDays"), maxDays: days("sessions.cli.maxDays") },
      };
    },
  };

  private smtp(): { settings: SmtpSettings | null; problem: string | null } {
    // A password the config pins goes only to a server the config pins too (Joel, 2026-11-29): otherwise a server
    // admin, or whoever took an admin's session, could point smtp.host or smtp.port at their own listener and have the
    // password nobody may read sent there. Set from the admin settings, changing them forgets it (`forgets`).
    if (this.pinned["smtp.password"]) {
      const loose = (["smtp.host", "smtp.port"] as const).filter((k) => !this.pinned[k]);
      if (loose.length) {
        const vars = loose.map((k) => settingDef(k)!.env).join(" and ");
        return {
          settings: null,
          problem: `the config sets the SMTP password but not ${loose.join(" and ")}, so no mail goes out: set ${vars} (or ${loose.map((k) => k.replace("smtp.", "")).join(" and ")} in [smtp]) too, so the password only goes to the server it is for`,
        };
      }
    }
    const host = this.get("smtp.host");
    if (host === null) return { settings: null, problem: null };
    const from = this.get("smtp.from");
    if (from === null) return { settings: null, problem: `an SMTP server is set but no sender: set smtp.from` };
    const port = Number(this.get("smtp.port"));
    const secure = this.get("smtp.secure");
    const user = this.get("smtp.user");
    const password = this.get("smtp.password");
    return {
      settings: {
        host: String(host),
        port,
        secure: secure === null ? port === 465 : secure === true,
        ...(user !== null ? { user: String(user) } : {}),
        ...(password !== null ? { password: String(password) } : {}),
        from: String(from),
      },
      problem: null,
    };
  }

  private def(key: string): SettingDef {
    const def = settingDef(key);
    if (!def) throw notFound(`No setting ${key}.`, "List them with `fontego admin settings`.");
    return def;
  }

  private entry(def: SettingDef): SettingEntry {
    this.fresh();
    const pin = this.pinned[def.key];
    const stored = this.stored.get(def.key);
    const value = this.get(def.key);
    const source: SettingEntry["source"] = pin ? pin.from : stored ? "admin" : "default";
    const display = def.secret
      ? value === null
        ? "(not set)"
        : "(set)"
      : Array.isArray(value)
        ? value.join(", ") || "(none)"
        : value === null
        ? def.key === "smtp.secure"
          ? "auto (on for port 465)"
          : "-"
        : String(value);
    return {
      key: def.key,
      group: def.group,
      type: def.type,
      description: def.description,
      value: def.secret ? null : value,
      display,
      default: def.default,
      source,
      pinned: !!pin,
      ...(pin ? { pinnedBy: pin.by } : {}),
      ...(def.secret ? { secret: true, isSet: value !== null } : {}),
      ...(stored && !pin ? { updatedAt: stored.updatedAt, updatedBy: stored.updatedBy === null ? null : (this.users.byId(stored.updatedBy)?.email ?? null) } : {}),
    };
  }
}
