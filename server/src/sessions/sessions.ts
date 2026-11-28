// Sessions: a browser or a machine with the CLI, signed in as someone. A session lives until it goes unused for its
// policy's idleDays, reaches its maxDays, or is closed. What proves it is a secret: the browser keeps a cookie; the
// CLI keeps an access token (one hour) and a refresh token that is swapped for a new pair on every use. A refresh
// token used twice means someone copied it, so the whole session closes.
//
// Only SHA-256 hashes of the secrets are stored.

import type { Database } from "bun:sqlite";
import type { Credential, SessionInfo } from "@fontego/core";
import { randomBytes } from "node:crypto";
import { now, sha256 } from "../db/database.ts";
import { nextId } from "../db/ids.ts";
import type { PolicySource } from "./policies.ts";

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
const secret = (kind: SecretKind) => PREFIX[kind] + randomBytes(32).toString("base64url");

export const secretKind = (value: string): SecretKind | null =>
  (Object.entries(PREFIX).find(([, p]) => value.startsWith(p))?.[0] as SecretKind | undefined) ?? null;

export class Sessions {
  constructor(
    private readonly db: Database,
    private readonly policies: PolicySource,
  ) {}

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
    return { session, cookie: this.issue(session.id, "cookie").value };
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

  private issue(sessionId: number, kind: SecretKind): { value: string; expiresAt: string | null } {
    const value = secret(kind);
    const expiresAt = kind === "access" ? new Date(Date.now() + ACCESS_TOKEN_SECONDS * 1000).toISOString() : null;
    this.db.query("INSERT INTO session_secrets (hash, session_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(sha256(value), sessionId, kind, now(), expiresAt);
    return { value, expiresAt };
  }

  private pair(sessionId: number): TokenPair {
    const access = this.issue(sessionId, "access");
    return { accessToken: access.value, accessExpiresAt: access.expiresAt!, refreshToken: this.issue(sessionId, "refresh").value };
  }

  /** The live session a cookie or an access token belongs to; using it keeps it alive. */
  find(value: string, kind: "cookie" | "access"): SessionRow | null {
    const row = this.db
      .query(
        `SELECT s.* FROM session_secrets x JOIN sessions s ON s.id = x.session_id
         WHERE x.hash = ? AND x.kind = ? AND (x.expires_at IS NULL OR x.expires_at > ?)`,
      )
      .get(sha256(value), kind, now()) as SessionRow | null;
    if (!row || !this.isActive(row)) return null;
    this.touch(row);
    return row;
  }

  private touch(s: SessionRow) {
    if (Date.now() - new Date(s.last_used_at).getTime() < TOUCH_MS) return;
    this.db.query("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(now(), s.id);
  }

  /**
   * Swaps a refresh token for a new pair. Null if it isn't valid; "reused" if it was already swapped, in which case
   * the session is closed: one of the two holders isn't the person.
   */
  refresh(refreshToken: string): { session: SessionRow; tokens: TokenPair } | "reused" | null {
    const row = this.db
      .query("SELECT session_id, used_at FROM session_secrets WHERE hash = ? AND kind = 'refresh'")
      .get(sha256(refreshToken)) as { session_id: number; used_at: string | null } | null;
    if (!row) return null;
    const session = this.get(row.session_id);
    if (!session || !this.isActive(session)) return null;
    if (row.used_at) {
      this.revoke(session.id, "a refresh token was used twice");
      return "reused";
    }
    const spent = this.db.query("UPDATE session_secrets SET used_at = ? WHERE hash = ? AND used_at IS NULL").run(now(), sha256(refreshToken));
    if (spent.changes !== 1) {
      this.revoke(session.id, "a refresh token was used twice");
      return "reused";
    }
    this.db.query("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(now(), session.id);
    this.db.query("DELETE FROM session_secrets WHERE session_id = ? AND kind = 'access' AND expires_at < ?").run(session.id, now());
    return { session: this.get(session.id)!, tokens: this.pair(session.id) };
  }

  /** The session behind any of its secrets, live or not (to close it). */
  bySecret(value: string): SessionRow | null {
    const row = this.db.query("SELECT session_id FROM session_secrets WHERE hash = ?").get(sha256(value)) as { session_id: number } | null;
    return row ? this.get(row.session_id) : null;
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
