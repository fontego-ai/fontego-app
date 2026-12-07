// One-time links: set up the first admin, accept an invitation, reset a password. The secret travels in the link's
// fragment (after #), so it never reaches a server log; only its SHA-256 is stored. Using one spends it.

import type { Database } from "bun:sqlite";
import type { LinkPurpose } from "@fontego/core";
import { randomBytes } from "node:crypto";
import { now, sha256 } from "../db/database.ts";

/** How long each kind of link works, in seconds. */
export const LINK_TTL: Record<LinkPurpose, number> = { setup: 24 * 3600, invite: 7 * 86400, reset: 3600 };

export interface LinkRow {
  id: number;
  purpose: LinkPurpose;
  user_id: number;
  expires_at: string;
}

export const linkUrl = (publicUrl: string, token: string) => `${publicUrl.replace(/\/+$/, "")}/#/link/${token}`;

/**
 * SQL: whether someone has an invitation (or the first admin's setup link) still waiting, so their account is
 * "invited". `userId` and `at` are SQL expressions (a column, a parameter): a list puts this in its own query, so one
 * query answers it for everyone, with the same rule as for one person.
 */
export const invitationWaiting = (userId: string, at: string) =>
  `EXISTS (SELECT 1 FROM links l WHERE l.user_id = ${userId} AND l.purpose IN ('setup', 'invite') AND l.used_at IS NULL AND l.expires_at > ${at})`;

export class Links {
  constructor(private readonly db: Database) {}

  /**
   * A new link. Earlier links of that person that weren't used stop working: only the newest one counts. `seconds`
   * shortens it, for a link that goes where more people read it than its kind's (the server's log).
   */
  create(userId: number, purpose: LinkPurpose, createdBy?: number, seconds = LINK_TTL[purpose]): { token: string; expiresAt: string } {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + Math.min(seconds, LINK_TTL[purpose]) * 1000).toISOString();
    this.db.transaction(() => {
      this.revokeAll(userId);
      this.db
        .query("INSERT INTO links (hash, purpose, user_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(sha256(token), purpose, userId, createdBy ?? null, now(), expiresAt);
    })();
    return { token, expiresAt };
  }

  /** The link, if it can still be used. */
  find(token: string): LinkRow | null {
    return (
      (this.db
        .query("SELECT id, purpose, user_id, expires_at FROM links WHERE hash = ? AND used_at IS NULL AND expires_at > ?")
        .get(sha256(token), now()) as LinkRow | null) ?? null
    );
  }

  /** Spends a link: true the first time, false ever after. */
  spend(id: number): boolean {
    return this.db.query("UPDATE links SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?").run(now(), id, now()).changes === 1;
  }

  /** Whether that person has an invitation or setup link still waiting. */
  pending(userId: number): boolean {
    return (this.db.query(`SELECT ${invitationWaiting("?1", "?2")} AS waiting`).get(userId, now()) as { waiting: number }).waiting === 1;
  }

  revokeAll(userId: number) {
    this.db.query("UPDATE links SET used_at = ? WHERE user_id = ? AND used_at IS NULL").run(now(), userId);
  }
}
