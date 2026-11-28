// The gate's own data: people, tokens, workspaces, members and the logs. Never file content (that lives in Git).

import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import type { Role } from "@fontego/core";

const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id          INTEGER PRIMARY KEY,
    email       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name        TEXT NOT NULL DEFAULT '',
    is_admin    INTEGER NOT NULL DEFAULT 0,
    disabled    INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
  );
  CREATE TABLE tokens (
    id           INTEGER PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    hash         TEXT NOT NULL UNIQUE,            -- sha256 of the token; the token itself is never stored
    label        TEXT NOT NULL DEFAULT '',
    kind         TEXT NOT NULL DEFAULT 'person' CHECK (kind IN ('person', 'agent')),
    created_at   TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at   TEXT
  );
  CREATE TABLE workspaces (
    id          INTEGER PRIMARY KEY,
    slug        TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    category    TEXT NOT NULL DEFAULT '',
    node        TEXT NOT NULL DEFAULT 'local',      -- where the workspace lives; one node in v1
    created_at  TEXT NOT NULL,
    archived    INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE members (
    workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role         TEXT NOT NULL CHECK (role IN ('reader', 'editor', 'admin')),
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE TABLE changes (                         -- who wrote each commit, whatever the commit's author says
    id          INTEGER PRIMARY KEY,
    workspace   TEXT NOT NULL,
    commit_id   TEXT NOT NULL,
    parent      TEXT,
    user_id     INTEGER NOT NULL,
    token_id    INTEGER NOT NULL,
    client      TEXT NOT NULL DEFAULT '',
    paths       TEXT NOT NULL,                    -- JSON
    created_at  TEXT NOT NULL
  );
  CREATE TABLE access_log (
    id          INTEGER PRIMARY KEY,
    at          TEXT NOT NULL,
    user_id     INTEGER,
    token_id    INTEGER,
    method      TEXT NOT NULL,
    route       TEXT NOT NULL,
    workspace   TEXT,
    status      INTEGER NOT NULL
  );
  CREATE INDEX access_log_at ON access_log(at);
  `,
  `
  CREATE TABLE login_codes (                     -- one-time codes that open a browser session (fontego open)
    hash        TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    used_at     TEXT
  );
  `,
];

export interface UserRow {
  id: number;
  email: string;
  name: string;
  is_admin: number;
  disabled: number;
  created_at: string;
}

export interface WorkspaceRow {
  id: number;
  slug: string;
  name: string;
  description: string;
  category: string;
  node: string;
  created_at: string;
  archived: number;
}

export interface Principal {
  user: { id: number; email: string; name: string; isAdmin: boolean };
  token: { id: number; label: string; kind: "person" | "agent" };
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => new Date().toISOString();

export const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export class Store {
  readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA foreign_keys = ON");
    this.db.run("PRAGMA busy_timeout = 5000");
    this.migrate();
  }

  private migrate() {
    const { user_version } = this.db.query("PRAGMA user_version").get() as { user_version: number };
    for (let v = user_version; v < MIGRATIONS.length; v++) {
      this.db.transaction(() => {
        this.db.run(MIGRATIONS[v]!);
        this.db.run(`PRAGMA user_version = ${v + 1}`);
      })();
    }
  }

  close() {
    this.db.close();
  }

  // --- users and tokens ---

  createUser(email: string, name: string, isAdmin = false): UserRow {
    const clean = email.trim();
    if (!/^[^\s@]+@[^\s@]+$/.test(clean)) throw new Error(`"${email}" is not an email address.`);
    this.db.query("INSERT INTO users (email, name, is_admin, created_at) VALUES (?, ?, ?, ?)").run(clean, name, isAdmin ? 1 : 0, now());
    return this.userByEmail(clean)!;
  }

  userByEmail(email: string): UserRow | null {
    return (this.db.query("SELECT * FROM users WHERE email = ?").get(email.trim()) as UserRow | null) ?? null;
  }

  listUsers(): UserRow[] {
    return this.db.query("SELECT * FROM users ORDER BY email").all() as UserRow[];
  }

  countUsers(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  }

  /** Creates a token and returns it in clear text, once. */
  createToken(userId: number, label: string, kind: "person" | "agent" = "person"): { id: number; token: string } {
    const token = `fontego_${randomBytes(32).toString("base64url")}`;
    const r = this.db
      .query("INSERT INTO tokens (user_id, hash, label, kind, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(userId, sha256(token), label, kind, now());
    return { id: Number(r.lastInsertRowid), token };
  }

  /** A one-time code, valid for a short while, that a browser trades for its own session. */
  createLoginCode(userId: number, seconds = 120): { code: string; expiresAt: string } {
    const code = randomBytes(24).toString("base64url");
    const expiresAt = new Date(Date.now() + seconds * 1000).toISOString();
    this.db.query("INSERT INTO login_codes (hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(sha256(code), userId, now(), expiresAt);
    return { code, expiresAt };
  }

  /** Spends a login code; returns its user id, or null if unknown, used or expired. */
  useLoginCode(code: string): number | null {
    const row = this.db.query("SELECT user_id, expires_at, used_at FROM login_codes WHERE hash = ?").get(sha256(code)) as
      | { user_id: number; expires_at: string; used_at: string | null }
      | null;
    if (!row || row.used_at || row.expires_at < now()) return null;
    const r = this.db.query("UPDATE login_codes SET used_at = ? WHERE hash = ? AND used_at IS NULL").run(now(), sha256(code));
    return r.changes === 1 ? row.user_id : null;
  }

  revokeToken(id: number) {
    this.db.query("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), id);
  }

  listTokens(userId: number) {
    return this.db
      .query("SELECT id, label, kind, created_at, last_used_at, revoked_at FROM tokens WHERE user_id = ? ORDER BY id")
      .all(userId) as Array<{ id: number; label: string; kind: string; created_at: string; last_used_at: string | null; revoked_at: string | null }>;
  }

  principalForToken(token: string): Principal | null {
    const row = this.db
      .query(
        `SELECT t.id AS token_id, t.label, t.kind, u.id AS user_id, u.email, u.name, u.is_admin
         FROM tokens t JOIN users u ON u.id = t.user_id
         WHERE t.hash = ? AND t.revoked_at IS NULL AND u.disabled = 0`,
      )
      .get(sha256(token)) as
      | { token_id: number; label: string; kind: "person" | "agent"; user_id: number; email: string; name: string; is_admin: number }
      | null;
    if (!row) return null;
    this.db.query("UPDATE tokens SET last_used_at = ? WHERE id = ?").run(now(), row.token_id);
    return {
      user: { id: row.user_id, email: row.email, name: row.name, isAdmin: row.is_admin === 1 },
      token: { id: row.token_id, label: row.label, kind: row.kind },
    };
  }

  // --- workspaces and members ---

  createWorkspace(slug: string, fields: { name?: string; description?: string; category?: string }): WorkspaceRow {
    if (!SLUG.test(slug)) throw new Error(`"${slug}" is not a valid workspace id (lowercase letters, digits and dashes).`);
    this.db
      .query("INSERT INTO workspaces (slug, name, description, category, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(slug, fields.name ?? slug, fields.description ?? "", fields.category ?? "", now());
    return this.workspace(slug)!;
  }

  workspace(slug: string): WorkspaceRow | null {
    return (this.db.query("SELECT * FROM workspaces WHERE slug = ? AND archived = 0").get(slug) as WorkspaceRow | null) ?? null;
  }

  updateWorkspace(slug: string, fields: { name?: string; description?: string; category?: string }) {
    const ws = this.workspace(slug);
    if (!ws) return;
    this.db
      .query("UPDATE workspaces SET name = ?, description = ?, category = ? WHERE id = ?")
      .run(fields.name ?? ws.name, fields.description ?? ws.description, fields.category ?? ws.category, ws.id);
  }

  listWorkspaces(): WorkspaceRow[] {
    return this.db.query("SELECT * FROM workspaces WHERE archived = 0 ORDER BY category, slug").all() as WorkspaceRow[];
  }

  roleOf(workspaceId: number, userId: number): Role | null {
    const r = this.db.query("SELECT role FROM members WHERE workspace_id = ? AND user_id = ?").get(workspaceId, userId) as { role: Role } | null;
    return r?.role ?? null;
  }

  setMember(workspaceId: number, userId: number, role: Role) {
    this.db
      .query("INSERT INTO members (workspace_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role")
      .run(workspaceId, userId, role);
  }

  removeMember(workspaceId: number, userId: number) {
    this.db.query("DELETE FROM members WHERE workspace_id = ? AND user_id = ?").run(workspaceId, userId);
  }

  members(workspaceId: number) {
    return this.db
      .query("SELECT u.id AS userId, u.email, u.name, m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY u.email")
      .all(workspaceId) as Array<{ userId: number; email: string; name: string; role: Role }>;
  }

  // --- logs ---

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
