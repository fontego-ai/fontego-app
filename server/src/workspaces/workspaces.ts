// Workspaces and their members. The files of each workspace live in its repository (storage/); this is who may use
// it and how it is described. A server admin can archive a workspace: it leaves everyone's lists and becomes
// read-only (the router refuses every write), until it is brought back or deleted for good.

import type { Database } from "bun:sqlite";
import { WORKSPACE_SLUG, type Role, type WorkspaceInfo } from "@fontego/core";
import { now } from "../db/database.ts";
import type { RepoStore } from "../storage/types.ts";

export interface WorkspaceRow {
  id: number;
  slug: string;
  name: string;
  description: string;
  category: string;
  node: string;
  created_at: string;
  archived: number;
  archived_at: string | null;
  /** JSON lists of path patterns (paths.ts); null while the workspace uses the instance's default */
  protected_paths: string | null;
  rejected_paths: string | null;
}

export interface WorkspaceFields {
  name?: string;
  description?: string;
  category?: string;
}

export class Workspaces {
  constructor(private readonly db: Database) {}

  create(slug: string, fields: WorkspaceFields): WorkspaceRow {
    if (!WORKSPACE_SLUG.test(slug)) throw new Error(`"${slug}" is not a valid workspace id (lowercase letters, digits and dashes).`);
    this.db
      .query("INSERT INTO workspaces (slug, name, description, category, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(slug, fields.name ?? slug, fields.description ?? "", fields.category ?? "", now());
    return this.get(slug)!;
  }

  /** A workspace, archived or not. */
  get(slug: string): WorkspaceRow | null {
    return (this.db.query("SELECT * FROM workspaces WHERE slug = ?").get(slug) as WorkspaceRow | null) ?? null;
  }

  update(slug: string, fields: WorkspaceFields) {
    const ws = this.get(slug);
    if (!ws) return;
    this.db
      .query("UPDATE workspaces SET name = ?, description = ?, category = ? WHERE id = ?")
      .run(fields.name ?? ws.name, fields.description ?? ws.description, fields.category ?? ws.category, ws.id);
  }

  /** The workspaces people see in their lists: not the archived ones. */
  list(): WorkspaceRow[] {
    return this.db.query("SELECT * FROM workspaces WHERE archived = 0 ORDER BY category, slug").all() as WorkspaceRow[];
  }

  /** Every workspace, archived ones too, for server admins. */
  listAll(): WorkspaceRow[] {
    return this.db.query("SELECT * FROM workspaces ORDER BY archived, category, slug").all() as WorkspaceRow[];
  }

  setArchived(id: number, archived: boolean) {
    this.db.query("UPDATE workspaces SET archived = ?, archived_at = ? WHERE id = ?").run(archived ? 1 : 0, archived ? now() : null, id);
  }

  /** Forgets a workspace and its members; its repository goes separately (RepoStore.remove). */
  remove(id: number) {
    this.db.query("DELETE FROM workspaces WHERE id = ?").run(id);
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
}

/** A workspace as the API shows it, with its head and last change. */
export async function workspaceInfo(repos: RepoStore, row: WorkspaceRow, role: Role | null): Promise<WorkspaceInfo> {
  const head = await repos.head(row.slug);
  const last = head ? (await repos.log(row.slug, { rev: head, limit: 1 }))[0] : undefined;
  return {
    slug: row.slug,
    name: row.name,
    description: row.description,
    category: row.category,
    createdAt: row.created_at,
    head,
    role,
    updatedAt: last?.date ?? null,
    updatedBy: last ? last.author.name || last.author.email : null,
    ...(row.archived && row.archived_at ? { archivedAt: row.archived_at } : {}),
  };
}
