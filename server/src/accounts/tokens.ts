// Tokens: what a person or one of their agents sends to prove who it is. Only their SHA-256 is stored.

import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { now, sha256 } from "../db/database.ts";
import type { Principal } from "../identity.ts";

export type TokenKind = "person" | "agent";

/** The label of the token behind a browser session (sessions/routes.ts). */
export const WEB_SESSION = "web session";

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

  /** Every token of a person: their sessions, their CLI and their agents. */
  revokeAll(userId: number) {
    this.db.query("UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(now(), userId);
  }

  /** The browser sessions of a person, except maybe one; their CLI and agents keep working. */
  revokeWebSessions(userId: number, except?: number) {
    this.db
      .query("UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND label = ? AND kind = 'person' AND revoked_at IS NULL AND id != ?")
      .run(now(), userId, WEB_SESSION, except ?? -1);
  }

  list(userId: number) {
    return this.db
      .query("SELECT id, label, kind, created_at, last_used_at, revoked_at FROM tokens WHERE user_id = ? ORDER BY id")
      .all(userId) as Array<{ id: number; label: string; kind: string; created_at: string; last_used_at: string | null; revoked_at: string | null }>;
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
      token: { id: row.token_id, label: row.label, kind: row.kind },
    };
  }
}
