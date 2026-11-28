// What happened and who did it: every API call (access log) and who wrote each commit, whatever the commit's
// author says.

import type { Database } from "bun:sqlite";
import type { Credential } from "@fontego/core";
import { now } from "../db/database.ts";

/** Enough of a credential to say which one it was */
export interface AuditCredential {
  type: "session" | "token";
  id: number;
}

/** token_id and session_id, for the log's two columns */
const ids = (c: AuditCredential | undefined): [number | null, number | null] =>
  !c ? [null, null] : c.type === "token" ? [c.id, null] : [null, c.id];

export class Audit {
  constructor(private readonly db: Database) {}

  recordChange(c: { workspace: string; commit: string; parent: string | null; userId: number; by: Credential; agent?: string | null; client: string; paths: unknown }) {
    this.db
      .query("INSERT INTO changes (workspace, commit_id, parent, user_id, token_id, session_id, agent, client, paths, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(c.workspace, c.commit, c.parent, c.userId, ...ids(c.by), c.agent ?? null, c.client, JSON.stringify(c.paths), now());
  }

  logAccess(a: { userId?: number; by?: Credential | AuditCredential; agent?: string | null; method: string; route: string; workspace?: string; status: number }) {
    this.db
      .query("INSERT INTO access_log (at, user_id, token_id, session_id, agent, method, route, workspace, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(now(), a.userId ?? null, ...ids(a.by), a.agent ?? null, a.method, a.route, a.workspace ?? null, a.status);
  }
}
