// What goes in each top-level folder of a workspace: one line its admins write, kept in the database like its name
// and description, never as a file inside it (the server knows nothing of what files mean, and a file of ours would
// clash with everyone's own). It shows on the folder's tile, in `fontego ls` and in `fontego info`, so people and
// agents know what goes where.
//
// Git has no folders, only files, so a folder that is moved or deleted can't take its line along without guessing.
// The line stays where it was, keyed by the folder's name: every read compares with the folders at the head, and one
// whose folder is gone comes out as not there (`exists: false`), to be taken away; if the folder comes back, so does
// its line. Only top-level folders take one for now (they are the workspace's map; deeper ones have their README).

import type { Database } from "bun:sqlite";
import { MAX_FOLDER_DESCRIPTIONS, normalizePath, PathError, type FolderInfo } from "@fontego/core";
import { now } from "../db/database.ts";
import { ApiError, badRequest } from "../errors.ts";
import type { RepoStore } from "../storage/types.ts";
import type { WorkspaceRow } from "./workspaces.ts";

interface Stored {
  path: string;
  description: string;
  updated_at: string;
  /** The name of who set it, or their email */
  updated_by: string | null;
}

export class FolderDescriptions {
  constructor(
    private readonly db: Database,
    private readonly repos: RepoStore,
  ) {}

  private stored(row: WorkspaceRow): Stored[] {
    return this.db
      .query(
        `SELECT f.path, f.description, f.updated_at, COALESCE(NULLIF(u.name, ''), u.email) AS updated_by
           FROM folder_descriptions f LEFT JOIN users u ON u.id = f.updated_by
          WHERE f.workspace_id = ? ORDER BY f.path`,
      )
      .all(row.id) as Stored[];
  }

  /**
   * The top-level folders at the head (or `head`, when the caller has it), each with its description, then the
   * descriptions whose folder is gone. One query and one listing of the top.
   */
  async list(row: WorkspaceRow, head?: string | null): Promise<FolderInfo[]> {
    const at = head === undefined ? await this.repos.head(row.slug) : head;
    const top = at ? (await this.repos.tree(row.slug, at, "", false)).filter((e) => e.type === "tree").map((e) => e.path) : [];
    const stored = new Map(this.stored(row).map((s) => [s.path, s]));
    const info = (path: string, exists: boolean): FolderInfo => {
      const s = stored.get(path);
      return { path, description: s?.description ?? null, exists, ...(s ? { updatedAt: s.updated_at, updatedBy: s.updated_by } : {}) };
    };
    const present = new Set(top);
    return [...top.map((p) => info(p, true)), ...[...stored.keys()].filter((p) => !present.has(p)).map((p) => info(p, false))];
  }

  /** The descriptions by folder, for a listing of the tree: one query, nothing compared (the listing has the folders). */
  byPath(row: WorkspaceRow): Map<string, string> {
    const rows = this.db.query("SELECT path, description FROM folder_descriptions WHERE workspace_id = ?").all(row.id) as Array<{ path: string; description: string }>;
    return new Map(rows.map((r) => [r.path, r.description]));
  }

  /** Sets a folder's line; the folder must be a top-level folder at the head. */
  async set(row: WorkspaceRow, folder: string, description: string, by: number) {
    const path = topFolder(folder);
    const head = await this.repos.head(row.slug);
    const entry = head ? await this.repos.entry(row.slug, head, path) : null;
    if (!entry) throw new ApiError(404, "no_folder", `There is no folder ${path}/ at the top of "${row.slug}".`, `See its top-level folders with \`fontego ls ${row.slug}\`.`);
    if (entry.type !== "tree") throw new ApiError(422, "not_a_folder", `${path} is a file in "${row.slug}", not a folder.`, "Only folders take a description.");
    this.db
      .transaction(() => {
        const has = this.db.query("SELECT 1 FROM folder_descriptions WHERE workspace_id = ? AND path = ?").get(row.id, path);
        const { n } = this.db.query("SELECT COUNT(*) AS n FROM folder_descriptions WHERE workspace_id = ?").get(row.id) as { n: number };
        if (!has && n >= MAX_FOLDER_DESCRIPTIONS) {
          throw new ApiError(
            422,
            "too_many_folders",
            `"${row.slug}" already has ${MAX_FOLDER_DESCRIPTIONS} folder descriptions, the most it can have.`,
            `Take away the ones of folders that are gone first: \`fontego workspace folders ${row.slug}\` marks them.`,
          );
        }
        this.db
          .query(
            `INSERT INTO folder_descriptions (workspace_id, path, description, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (workspace_id, path) DO UPDATE SET description = excluded.description, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
          )
          .run(row.id, path, description, now(), by);
      })
      .immediate();
  }

  /**
   * A new workspace's first lines (what its template says), for the top-level folders it has at its head: one listing
   * of the top and one transaction. The paths are top-level folders already (templates.ts checks them). Returns the
   * folders that got their line.
   */
  async seed(row: WorkspaceRow, lines: Array<{ path: string; description: string }>, by: number): Promise<string[]> {
    const head = await this.repos.head(row.slug);
    const top = new Set(head ? (await this.repos.tree(row.slug, head, "", false)).filter((e) => e.type === "tree").map((e) => e.path) : []);
    const present = lines.filter((l) => top.has(l.path)).slice(0, MAX_FOLDER_DESCRIPTIONS);
    const at = now();
    const insert = this.db.query(
      `INSERT INTO folder_descriptions (workspace_id, path, description, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, path) DO UPDATE SET description = excluded.description, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    );
    this.db.transaction(() => present.forEach((l) => insert.run(row.id, l.path, l.description, at, by)))();
    return present.map((l) => l.path);
  }

  /** Takes a folder's line away, whether the folder is there or not; nothing happens if it has none (false). */
  remove(row: WorkspaceRow, folder: string): boolean {
    return this.db.query("DELETE FROM folder_descriptions WHERE workspace_id = ? AND path = ?").run(row.id, topFolder(folder)).changes > 0;
  }
}

/** A top-level folder's name, checked like any path; deeper folders are refused, with where their description goes. */
function topFolder(raw: string): string {
  let path: string;
  try {
    path = normalizePath(raw.replace(/\/+$/, ""));
  } catch (e) {
    if (e instanceof PathError) throw badRequest(e.code, e.message, e.hint);
    throw e;
  }
  if (path.includes("/")) {
    throw new ApiError(
      422,
      "not_top_folder",
      `Only top-level folders take a description, and ${path} is inside ${path.split("/")[0]}/.`,
      "Say what goes in a deeper folder in a README.md inside it: the web app shows it under the folder's files.",
    );
  }
  return path;
}
