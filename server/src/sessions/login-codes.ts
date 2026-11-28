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

  /** Spends a code; returns its user id, or null if unknown, used or expired. */
  use(code: string): number | null {
    const row = this.db.query("SELECT user_id, expires_at, used_at FROM login_codes WHERE hash = ?").get(sha256(code)) as
      | { user_id: number; expires_at: string; used_at: string | null }
      | null;
    if (!row || row.used_at || row.expires_at < now()) return null;
    const r = this.db.query("UPDATE login_codes SET used_at = ? WHERE hash = ? AND used_at IS NULL").run(now(), sha256(code));
    return r.changes === 1 ? row.user_id : null;
  }
}
