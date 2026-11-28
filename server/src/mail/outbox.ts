// A record of the mail the server sends. What can't go out (no SMTP, or sending failed) waits here, with its link, for
// a server admin to pass on by hand. Sent messages keep no link: once a message is out, its link lives only in it.

import type { Database } from "bun:sqlite";
import type { OutboxMessage } from "@fontego/core";
import { now } from "../db/database.ts";

export class Outbox {
  constructor(private readonly db: Database) {}

  record(m: { to: string; subject: string; kind: string; status: "sent" | "held"; link?: string; reason?: string }) {
    this.db
      .query("INSERT INTO outbox (created_at, to_addr, subject, kind, status, link, reason) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(now(), m.to, m.subject, m.kind, m.status, m.status === "held" ? (m.link ?? null) : null, m.reason ?? null);
  }

  /** Messages waiting for an admin, newest first. */
  held(limit = 100): OutboxMessage[] {
    return this.db
      .query(
        `SELECT id, created_at AS createdAt, to_addr AS "to", subject, kind, link, reason
         FROM outbox WHERE status = 'held' ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as OutboxMessage[];
  }
}
