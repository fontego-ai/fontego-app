// Sessions: a browser or a machine with the CLI, signed in as someone. A session lives until it goes unused for its
// policy's idleDays, reaches its maxDays, or is closed. What proves it is a secret: the browser keeps a cookie; the
// CLI keeps an access token (one hour) and a refresh token that is swapped for a new pair on every use. A refresh
// token used twice means someone copied it, so the whole session closes.
//
// Only SHA-256 hashes of the secrets are stored.

import type { Database } from "bun:sqlite";
import type { Credential, SessionInfo } from "@fontego/core";
import { now } from "../db/database.ts";
import { nextId } from "../db/ids.ts";
import type { PolicySource } from "./policies.ts";
import { RotatingSecrets } from "./secrets.ts";

export type SessionKind = "web" | "cli";
type SecretKind = "cookie" | "access" | "refresh";

export const ACCESS_TOKEN_SECONDS = 3600;
const PREFIX: Record<SecretKind, string> = { cookie: "fontego_ws_", access: "fontego_at_", refresh: "fontego_rt_" };
/** Writes to last_used_at at most this often, so reading doesn't mean writing on every request */
const TOUCH_MS = 60_000;

export interface SessionRow {
  id: number;
  user_id: number;
  kind: SessionKind;
  label: string;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  revoked_at: string | null;
  revoke_reason: string | null;
}

export interface TokenPair {
  accessToken: string;
  accessExpiresAt: string;
  refreshToken: string;
}

const days = (n: number) => n * 86_400_000;

export const secretKind = (value: string): SecretKind | null =>
  (Object.entries(PREFIX).find(([, p]) => value.startsWith(p))?.[0] as SecretKind | undefined) ?? null;

export class Sessions {
  private readonly secrets: RotatingSecrets<SecretKind>;

  constructor(
    private readonly db: Database,
    private readonly policies: PolicySource,
  ) {
    this.secrets = new RotatingSecrets(db, { table: "session_secrets", owner: "session_id" }, PREFIX);
  }

  /**
   * When a session ends if nothing else happens: unused for the policy's idleDays, or at its maximum. The maximum is
   * the one it opened with, or the policy's now if an admin lowered it since; raising it doesn't stretch open sessions.
   */
  endsAt(s: SessionRow): Date {
    const policy = this.policies.current()[s.kind];
    const idle = new Date(s.last_used_at).getTime() + days(policy.idleDays);
    const max = Math.min(new Date(s.expires_at).getTime(), new Date(s.created_at).getTime() + days(policy.maxDays));
    return new Date(Math.min(idle, max));
  }

  isActive(s: SessionRow, at = new Date()): boolean {
    return !s.revoked_at && this.endsAt(s) > at;
  }

  /** A session as its owner or a server admin sees it; `current` when it is the one the asking request came with. */
  info(s: SessionRow, asking: Credential | null): SessionInfo {
    return {
      id: s.id,
      kind: s.kind,
      label: s.label,
      createdAt: s.created_at,
      lastUsedAt: s.last_used_at,
      expiresAt: this.endsAt(s).toISOString(),
      current: asking?.type === "session" && asking.id === s.id,
    };
  }

  get(id: number): SessionRow | null {
    return (this.db.query("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | null) ?? null;
  }

  /** Gives a session another name (its owner's choice, checked by the caller); returns it as it is now. */
  rename(id: number, label: string): SessionRow {
    this.db.query("UPDATE sessions SET label = ? WHERE id = ?").run(label, id);
    return this.get(id)!;
  }

  /** Opens a session. Returns it with its first secret: a cookie for the web, a token pair for the CLI. */
  openWeb(userId: number, label: string): { session: SessionRow; cookie: string } {
    const session = this.create(userId, "web", label);
    return { session, cookie: this.issue(session.id, "cookie") };
  }

  openCli(userId: number, label: string): { session: SessionRow; tokens: TokenPair } {
    const session = this.create(userId, "cli", label);
    return { session, tokens: this.pair(session.id) };
  }

  private create(userId: number, kind: SessionKind, label: string): SessionRow {
    const at = now();
    const expires = new Date(Date.now() + days(this.policies.current()[kind].maxDays)).toISOString();
    const r = this.db
      .query(`INSERT INTO sessions (id, user_id, kind, label, created_at, last_used_at, expires_at) VALUES (${nextId("sessions")}, ?, ?, ?, ?, ?, ?)`)
      .run(userId, kind, label.slice(0, 120), at, at, expires);
    return this.get(Number(r.lastInsertRowid))!;
  }

  private issue(sessionId: number, kind: SecretKind): string {
    return this.secrets.issue(sessionId, kind, kind === "access" ? new Date(Date.now() + ACCESS_TOKEN_SECONDS * 1000).toISOString() : null);
  }

  /** An access token and a refresh token; `parent`: the refresh token they were given for, when renewing. */
  private pair(sessionId: number, parent: string | null = null): TokenPair {
    const accessExpiresAt = new Date(Date.now() + ACCESS_TOKEN_SECONDS * 1000).toISOString();
    return {
      accessToken: this.secrets.issue(sessionId, "access", accessExpiresAt, parent),
      accessExpiresAt,
      refreshToken: this.secrets.issue(sessionId, "refresh", null, parent),
    };
  }

  /** The live session a cookie or an access token belongs to; using it keeps it alive. */
  find(value: string, kind: "cookie" | "access"): SessionRow | null {
    const id = this.secrets.liveOwner(value, kind);
    const row = id === null ? null : this.get(id);
    if (!row || !this.isActive(row)) return null;
    this.touch(row);
    return row;
  }

  private touch(s: SessionRow) {
    if (Date.now() - new Date(s.last_used_at).getTime() < TOUCH_MS) return;
    this.db.query("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(now(), s.id);
  }

  /**
   * Swaps a refresh token for a new pair (the same one again for a retry within the grace: secrets.ts). Null if it
   * isn't valid; "reused" if it was already swapped, in which case the session is closed: one of the two holders isn't
   * the person.
   */
  refresh(refreshToken: string): { session: SessionRow; tokens: TokenPair } | "reused" | null {
    const spent = this.secrets.spend(refreshToken, "refresh");
    if (!spent) return null;
    const session = this.get(spent.owner);
    if (!session || !this.isActive(session)) return null;
    if (spent.reused) {
      this.revoke(session.id, "a refresh token was used twice");
      return "reused";
    }
    // A retry of the same request (secrets.ts): the same pair, never a second one
    if (spent.again !== null) return { session, tokens: JSON.parse(spent.again) as TokenPair };
    this.db.query("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(now(), session.id);
    this.secrets.forgetEnded(session.id, "access");
    const tokens = this.pair(session.id, spent.parent);
    this.secrets.remember(session.id, refreshToken, JSON.stringify(tokens));
    return { session: this.get(session.id)!, tokens };
  }

  /** The session behind any of its secrets, live or not (to close it). */
  bySecret(value: string): SessionRow | null {
    const id = this.secrets.ownerOf(value);
    return id === null ? null : this.get(id);
  }

  revoke(id: number, reason: string) {
    this.db.query("UPDATE sessions SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL").run(now(), reason, id);
  }

  /** Closes every session of a person, maybe except one. */
  revokeAll(userId: number, reason: string, except?: number) {
    this.db
      .query("UPDATE sessions SET revoked_at = ?, revoke_reason = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?")
      .run(now(), reason, userId, except ?? -1);
  }

  /**
   * Open sessions, newest first: of one person, or of everyone. Closed ones stay in the table for the log, so they are
   * left out by the query; the ones that ran out of time, by their policy.
   */
  list(opts: { userId?: number } = {}): SessionRow[] {
    const rows = (
      opts.userId === undefined
        ? this.db.query("SELECT * FROM sessions WHERE revoked_at IS NULL ORDER BY id DESC").all()
        : this.db.query("SELECT * FROM sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY id DESC").all(opts.userId)
    ) as SessionRow[];
    return rows.filter((s) => this.isActive(s));
  }
}

/** "Firefox on Linux", from a browser's User-Agent; good enough to tell sessions apart in a list. */
export function browserLabel(userAgent: string | null): string {
  const ua = userAgent ?? "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "A browser";
  const os = /Android/.test(ua)
    ? "Android"
    : /iPhone|iPad/.test(ua)
      ? "iOS"
      : /Windows/.test(ua)
        ? "Windows"
        : /Mac OS X/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return os ? `${browser} on ${os}` : browser;
}
