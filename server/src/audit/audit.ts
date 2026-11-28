// What happened and who did it: every API call (access log) and who wrote each commit, whatever the commit's
// author says.

import type { Database } from "bun:sqlite";
import type { AccessEntry, ChangeEntry, Credential } from "@fontego/core";
import { now } from "../db/database.ts";

/** Enough of a credential to say which one it was */
export interface AuditCredential {
  type: "session" | "token" | "app";
  id: number;
}

/** How often someone's last activity is written, at most: People says "Active 12 min ago", not to the second */
export const ACTIVITY_EVERY_MS = 60_000;

/** token_id, session_id and app_id, for the log's three columns */
const ids = (c: AuditCredential | undefined): [number | null, number | null, number | null] => [
  c?.type === "token" ? c.id : null,
  c?.type === "session" ? c.id : null,
  c?.type === "app" ? c.id : null,
];

export class Audit {
  /** Workspaces whose change log may lack commits at the top: a row that failed, or a start (files/write.ts) */
  readonly unrecorded = new Set<string>();

  constructor(private readonly db: Database) {}

  /**
   * Who wrote a commit. `by` is null for what `fontego-server` writes on the server itself (an import at install).
   * `at` is when, for a row rebuilt later from its commit.
   */
  recordChange(c: {
    workspace: string;
    commit: string;
    parent: string | null;
    userId: number;
    by: Credential | AuditCredential | null;
    agent?: string | null;
    client: string;
    paths: unknown;
    at?: string;
  }) {
    this.db
      .query("INSERT INTO changes (workspace, commit_id, parent, user_id, token_id, session_id, app_id, agent, client, paths, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(c.workspace, c.commit, c.parent, c.userId, ...ids(c.by ?? undefined), c.agent ?? null, c.client, JSON.stringify(c.paths), c.at ?? now());
  }

  /** Whether the change log has a commit. */
  hasChange(workspace: string, commit: string): boolean {
    return this.db.query("SELECT 1 FROM changes WHERE workspace = ? AND commit_id = ?").get(workspace, commit) !== null;
  }

  /** Forgets what a creation that never became a workspace recorded: its commits went with it. */
  forgetCreation(workspace: string, since: string) {
    this.db.query("DELETE FROM changes WHERE workspace = ? AND created_at >= ?").run(workspace, since);
  }

  /**
   * Logs one API call. A call by someone also moves their last activity forward (users.last_active_at, what People
   * and a workspace's members show), at most once a minute: the row only changes when it is a minute old, so reading
   * it never means reading the whole log, and several processes agree without keeping anything in memory. Both go in
   * one transaction: one write per call, as before.
   */
  logAccess(a: {
    userId?: number;
    by?: Credential | AuditCredential;
    agent?: string | null;
    /** The client it came through: fontego, web, mcp or api */
    client?: string;
    method: string;
    route: string;
    workspace?: string;
    /** What the call acted on, when its operation says ("token 12") */
    target?: string;
    status: number;
  }) {
    const at = now();
    const due = new Date(Date.parse(at) - ACTIVITY_EVERY_MS).toISOString();
    this.db.transaction(() => {
      this.db
        .query("INSERT INTO access_log (at, user_id, token_id, session_id, app_id, agent, client, method, route, workspace, target, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(at, a.userId ?? null, ...ids(a.by), a.agent ?? null, a.client ?? null, a.method, a.route, a.workspace ?? null, a.target ?? null, a.status);
      if (a.userId !== undefined) {
        this.db.query("UPDATE users SET last_active_at = ?1 WHERE id = ?2 AND (last_active_at IS NULL OR last_active_at <= ?3)").run(at, a.userId, due);
      }
    })();
  }

  /** API calls, newest first, maybe of one person or workspace, or since a moment. */
  accesses(f: { userId?: number; workspace?: string; since?: string; limit: number }): AccessEntry[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (f.userId !== undefined) (where.push("a.user_id = ?"), args.push(f.userId));
    if (f.workspace) (where.push("a.workspace = ?"), args.push(f.workspace));
    if (f.since) (where.push("a.at >= ?"), args.push(f.since));
    const rows = this.db
      .query(
        `SELECT a.at, u.email, a.method, a.route, a.workspace, a.target, a.status, a.agent, a.client,
                s.kind AS s_kind, s.label AS s_label, t.id AS t_id, t.label AS t_label, p.name AS p_name, p.client_id AS p_client
         FROM access_log a
         LEFT JOIN users u ON u.id = a.user_id
         LEFT JOIN sessions s ON s.id = a.session_id
         LEFT JOIN tokens t ON t.id = a.token_id
         LEFT JOIN apps p ON p.id = a.app_id
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY a.id DESC LIMIT ?`,
      )
      .all(...args, f.limit) as Array<Record<string, string | number | null>>;
    return rows.map((r) => ({
      at: r.at as string,
      user: (r.email as string | null) ?? null,
      credential: describe(r),
      agent: (r.agent as string | null) ?? null,
      client: (r.client as string | null) ?? null,
      method: r.method as string,
      route: r.route as string,
      workspace: (r.workspace as string | null) ?? null,
      target: (r.target as string | null) ?? null,
      status: r.status as number,
    }));
  }

  /** Commits, newest first, with who wrote them and how they had signed in. */
  changes(f: { userId?: number; workspace?: string; limit: number }): ChangeEntry[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (f.userId !== undefined) (where.push("c.user_id = ?"), args.push(f.userId));
    if (f.workspace) (where.push("c.workspace = ?"), args.push(f.workspace));
    const rows = this.db
      .query(
        `SELECT c.created_at AS at, c.workspace, c.commit_id, u.email, c.agent, c.client, c.paths,
                s.kind AS s_kind, s.label AS s_label, t.id AS t_id, t.label AS t_label, p.name AS p_name, p.client_id AS p_client
         FROM changes c
         LEFT JOIN users u ON u.id = c.user_id
         LEFT JOIN sessions s ON s.id = c.session_id
         LEFT JOIN tokens t ON t.id = c.token_id
         LEFT JOIN apps p ON p.id = c.app_id
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY c.id DESC LIMIT ?`,
      )
      .all(...args, f.limit) as Array<Record<string, string | number | null>>;
    return rows.map((r) => ({
      at: r.at as string,
      workspace: r.workspace as string,
      commit: r.commit_id as string,
      user: (r.email as string | null) ?? null,
      credential: describe(r),
      agent: (r.agent as string | null) ?? null,
      client: r.client as string,
      files: (JSON.parse(r.paths as string) as unknown[]).length,
    }));
  }
}

/** "cli joel-laptop", "web Firefox on Linux", "token CI of the website" or "app Claude (claude.ai)", from the joined columns. */
function describe(r: Record<string, string | number | null>): string | null {
  if (r.s_kind) return `${r.s_kind} ${r.s_label ?? ""}`.trim();
  if (r.t_id !== null && r.t_id !== undefined) return `token ${r.t_label || "unnamed"}`;
  if (r.p_client) return `app ${r.p_name} (${new URL(String(r.p_client)).host})`;
  return null;
}
