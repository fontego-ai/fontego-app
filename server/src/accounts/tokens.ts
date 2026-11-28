// Tokens: what a person or one of their agents sends to prove who it is. Only their SHA-256 is stored.

import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { now, sha256 } from "../db/database.ts";
import type { Principal } from "../identity.ts";

export type TokenKind = "person" | "agent";

export class Tokens {
  constructor(private readonly db: Database) {}

  /** Creates a token and returns it in clear text, once. */
  create(userId: number, label: string, kind: TokenKind = "person"): { id: number; token: string } {
    const token = `fontego_${randomBytes(32).toString("base64url")}`;
    const r = this.db
      .query("INSERT INTO tokens (user_id, hash, label, kind, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(userId, sha256(token), label, kind, now());
    return { id: Number(r.lastInsertRowid), token };
  }

  revoke(id: number) {
    this.db.query("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), id);
  }

  /** Whether a token still works (not revoked); its person may still be disabled, which the caller checks. */
  isActive(id: number): boolean {
    return this.db.query("SELECT 1 FROM tokens WHERE id = ? AND revoked_at IS NULL").get(id) !== null;
  }

  /** Every token of a person: their sessions, their CLI and their agents. */
  revokeAll(userId: number) {
    this.db.query("UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(now(), userId);
  }

  list(userId: number) {
    return this.db
      .query("SELECT id, label, kind, created_at, last_used_at, revoked_at FROM tokens WHERE user_id = ? ORDER BY id")
      .all(userId) as Array<{ id: number; label: string; kind: string; created_at: string; last_used_at: string | null; revoked_at: string | null }>;
  }

  /** Tokens that still work, of everyone or of one person, newest first. */
  listActive(userId?: number) {
    return (
      userId === undefined
        ? this.db.query("SELECT id, user_id, label, kind, created_at, last_used_at FROM tokens WHERE revoked_at IS NULL ORDER BY id DESC").all()
        : this.db.query("SELECT id, user_id, label, kind, created_at, last_used_at FROM tokens WHERE revoked_at IS NULL AND user_id = ? ORDER BY id DESC").all(userId)
    ) as Array<{ id: number; user_id: number; label: string; kind: "person" | "agent"; created_at: string; last_used_at: string | null }>;
  }

  /** Who a token belongs to, if it is valid; also notes that it was used. */
  principal(token: string): Principal | null {
    const row = this.db
      .query(
        `SELECT t.id AS token_id, t.label, t.kind, u.id AS user_id, u.email, u.name, u.is_admin
         FROM tokens t JOIN users u ON u.id = t.user_id
         WHERE t.hash = ? AND t.revoked_at IS NULL AND u.disabled = 0`,
      )
      .get(sha256(token)) as
      | { token_id: number; label: string; kind: TokenKind; user_id: number; email: string; name: string; is_admin: number }
      | null;
    if (!row) return null;
    this.db.query("UPDATE tokens SET last_used_at = ? WHERE id = ?").run(now(), row.token_id);
    return {
      user: { id: row.user_id, email: row.email, name: row.name, isAdmin: row.is_admin === 1 },
      credential: { type: "token", id: row.token_id, kind: row.kind, label: row.label, expiresAt: null },
    };
  }
}
