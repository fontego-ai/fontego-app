// One-time codes that open a browser session already signed in (`fontego open`). Only their SHA-256 is stored.

import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { now, sha256 } from "../db/database.ts";

export class LoginCodes {
  constructor(private readonly db: Database) {}

  /** A code that a browser trades for its own session, valid for a short while. */
  create(userId: number, seconds = 120): { code: string; expiresAt: string } {
    const code = randomBytes(24).toString("base64url");
    const expiresAt = new Date(Date.now() + seconds * 1000).toISOString();
    this.db.query("DELETE FROM login_codes WHERE expires_at < ?").run(new Date(Date.now() - 86_400_000).toISOString());
    this.db.query("INSERT INTO login_codes (hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(sha256(code), userId, now(), expiresAt);
    return { code, expiresAt };
  }

  /** Spends every code of a person not used yet (their account was disabled): none opens a session afterwards. */
  spendAll(userId: number) {
    this.db.query("UPDATE login_codes SET used_at = ? WHERE user_id = ? AND used_at IS NULL").run(now(), userId);
  }

  /** Whose a code is, if it can still be used, without spending it. */
  owner(code: string): number | null {
    const row = this.db.query("SELECT user_id FROM login_codes WHERE hash = ? AND used_at IS NULL AND expires_at > ?").get(sha256(code), now()) as { user_id: number } | null;
    return row?.user_id ?? null;
  }

  /** Spends a code; returns its user id, or null if unknown, used, expired, or its person is disabled. */
  use(code: string): number | null {
    const row = this.db
      .query("SELECT c.user_id, c.expires_at, c.used_at, u.disabled FROM login_codes c JOIN users u ON u.id = c.user_id WHERE c.hash = ?")
      .get(sha256(code)) as { user_id: number; expires_at: string; used_at: string | null; disabled: number } | null;
    if (!row || row.used_at || row.expires_at < now() || row.disabled) return null;
    const r = this.db.query("UPDATE login_codes SET used_at = ? WHERE hash = ? AND used_at IS NULL").run(now(), sha256(code));
    return r.changes === 1 ? row.user_id : null;
  }
}
