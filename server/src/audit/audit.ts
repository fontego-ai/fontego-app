// What happened and who did it: every API call (access log) and who wrote each commit, whatever the commit's
// author says.

import type { Database } from "bun:sqlite";
import { now } from "../db/database.ts";

export class Audit {
  constructor(private readonly db: Database) {}

  recordChange(c: { workspace: string; commit: string; parent: string | null; userId: number; tokenId: number; client: string; paths: unknown }) {
    this.db
      .query("INSERT INTO changes (workspace, commit_id, parent, user_id, token_id, client, paths, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(c.workspace, c.commit, c.parent, c.userId, c.tokenId, c.client, JSON.stringify(c.paths), now());
  }

  logAccess(a: { userId?: number; tokenId?: number; method: string; route: string; workspace?: string; status: number }) {
    this.db
      .query("INSERT INTO access_log (at, user_id, token_id, method, route, workspace, status) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(now(), a.userId ?? null, a.tokenId ?? null, a.method, a.route, a.workspace ?? null, a.status);
  }
}
