// Workspaces and their members. The files of each workspace live in its repository (storage/); this is who may use
// it and how it is described. A server admin can archive a workspace: it leaves everyone's lists and becomes
// read-only (the router refuses every write), until it is brought back or deleted for good.
//
// A new workspace's id is reserved before anything is written for it (reserve), and nobody sees it until its
// repository, its admin and its files are ready (publish). A creation that was interrupted keeps its reservation:
// creating the workspace again takes it over and starts afresh, and a server admin can delete it.

import type { Database } from "bun:sqlite";
import { MAX_TAGS, WORKSPACE_SLUG, type Commit, type Role, type WorkspaceIcon, type WorkspaceInfo } from "@fontego/core";
import { gateWriters, lastChangeOf, whoMade, type GateWriter } from "../activity/changes.ts";
import { commitOf, writerOfRow } from "../activity/history.ts";
import type { Context } from "../context.ts";
import { randomBytes } from "node:crypto";
import { now } from "../db/database.ts";
import { nextId } from "../db/ids.ts";
import { ApiError, notFound } from "../errors.ts";
import { iconOf } from "./icons.ts";
import { instructionsOf } from "./instructions.ts";
import { tagsOf } from "./tags.ts";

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
  /** JSON list of the paths where both additions are kept (paths.ts); its own always, empty unless its admins say */
  union_paths: string;
  /** While it is being created, the creation that reserved its id ("<pid>:<random>"); null once it is ready */
  creating: string | null;
  /** Its icon's name (core's icons.ts), or null; read it with iconOf */
  icon: string | null;
  /** JSON list of its tags, as kept; read it with tagsOf */
  tags: string;
  /** JSON list of the files it names for agents to read first (core's instructions.ts); read it with instructionsOf */
  instructions: string;
}

/** A new workspace's id, reserved for one creation. */
export interface Reservation {
  row: WorkspaceRow;
  /** The creation that was interrupted, as it left it, when this one takes it over: what it left must go first */
  interrupted: WorkspaceRow | null;
}

/**
 * What a token is limited to (a session has no scope: it reaches what its person does). Its workspaces by id, or null
 * for every one of its person's, now and later; and whether it also writes files or only reads.
 */
export interface Scope {
  workspaceIds: number[] | null;
  write: boolean;
}

/**
 * Who asks, as far as workspaces go: a person through one of their credentials (a Principal is one). A server admin's
 * session reaches every workspace, as admin; a token never acts as a server admin (`isAdmin` is false for it) and
 * reaches only its scope.
 */
export interface Viewer {
  user: { id: number; isAdmin: boolean };
  scope: Scope | null;
}

/** The most a token can do in a workspace: read, or also write files. Never manage it (members, paths, settings). */
export const tokenCeiling = (scope: Scope): Role => (scope.write ? "editor" : "reader");

/**
 * The one rule for what someone may do in each workspace through a credential, as SQL over `workspaces w`: the
 * person's role (admin in every one for a server admin), and for a token only within its scope and up to its ceiling,
 * never above its person. `person` is the person's role, `role` what this credential may do, and `reaches` whether it
 * reaches the workspace at all. Every list, one workspace (roleIn, also for the live streams and presence) and the
 * directory (accounts/people.ts) use it.
 */
export function reach(viewer: Viewer) {
  const person = "(CASE WHEN $reach_admin THEN 'admin' ELSE m.role END)";
  return {
    join: "LEFT JOIN members m ON m.workspace_id = w.id AND m.user_id = $reach_viewer",
    person,
    role: `(CASE WHEN $reach_ceiling IS NULL OR ${person} IS NULL THEN ${person} WHEN $reach_ceiling = 'reader' THEN 'reader'
                 WHEN ${person} = 'admin' THEN 'editor' ELSE ${person} END)`,
    reaches: "(($reach_admin OR m.role IS NOT NULL) AND ($reach_scope IS NULL OR w.id IN (SELECT value FROM json_each($reach_scope))))",
    args: {
      $reach_viewer: viewer.user.id,
      $reach_admin: viewer.user.isAdmin ? 1 : 0,
      $reach_scope: viewer.scope?.workspaceIds ? JSON.stringify(viewer.scope.workspaceIds) : null,
      $reach_ceiling: viewer.scope ? tokenCeiling(viewer.scope) : null,
    },
  };
}

/**
 * What everyone who isn't a member of a workspace gets, whether it exists or not: nothing tells them it is there.
 * The router answers this to calls on a workspace, and so does anything else that names one.
 */
export const noWorkspace = (slug: string) =>
  notFound(`No workspace "${slug}" for you.`, "List yours with GET /v1/workspaces (or `fontego workspaces`).");

export interface WorkspaceFields {
  name?: string;
  description?: string;
  category?: string;
  /** Null: none; left out: as it is (none, for a new one) */
  icon?: WorkspaceIcon | null;
  /** As they are kept (TagList in core); left out: as they are */
  tags?: string[];
  /** As they are kept (InstructionList in core); left out: as they are */
  instructions?: string[];
}

/** What adding a tag did: added it at the end, found it there already, or found the workspace full. */
export type TagAdded = "added" | "had" | "full";

export class Workspaces {
  /** The creations this process is running, by their reservation */
  private readonly mine = new Set<string>();

  constructor(private readonly db: Database) {}

  /**
   * Reserves an id for a new workspace, before anything is written for it: only one creation gets it. Null when the
   * id is taken, by a workspace or by a creation still running; a creation that was interrupted is taken over.
   */
  reserve(slug: string, fields: WorkspaceFields): Reservation | null {
    if (!WORKSPACE_SLUG.test(slug)) throw new Error(`"${slug}" is not a valid workspace id (lowercase letters, digits and dashes).`);
    const tag = `${process.pid}:${randomBytes(6).toString("hex")}`;
    const values = [fields.name ?? slug, fields.description ?? "", fields.category ?? "", fields.icon ?? null, JSON.stringify(fields.tags ?? []), now(), tag] as const;
    const reserved = this.db
      .transaction((): Reservation | null => {
        const added = this.db
          // Never an id another workspace had (db/ids.ts): a token's list of workspaces names them by id
          .query(
            `INSERT INTO workspaces (id, slug, name, description, category, icon, tags, created_at, creating)
             VALUES (${nextId("workspaces")}, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (slug) DO NOTHING`,
          )
          .run(slug, ...values);
        if (added.changes) return { row: this.find(slug)!, interrupted: null };
        const held = this.find(slug);
        if (!held?.creating || this.running(held)) return null;
        this.db
          .query("UPDATE workspaces SET name = ?, description = ?, category = ?, icon = ?, tags = ?, created_at = ?, creating = ? WHERE id = ? AND creating = ?")
          .run(...values, held.id, held.creating);
        this.db.query("DELETE FROM members WHERE workspace_id = ?").run(held.id);
        return { row: this.find(slug)!, interrupted: held };
      })
      .immediate();
    if (reserved) this.mine.add(tag);
    return reserved;
  }

  /** The creation is done: from now on the workspace is there for its members. */
  publish(row: WorkspaceRow) {
    this.mine.delete(row.creating ?? "");
    const r = this.db.query("UPDATE workspaces SET creating = NULL WHERE id = ? AND creating = ?").run(row.id, row.creating);
    if (!r.changes) throw new Error(`The creation of "${row.slug}" lost its reservation.`);
  }

  /** The creation ends without a workspace: its reservation goes, unless another creation has taken it over. */
  release(row: WorkspaceRow) {
    this.mine.delete(row.creating ?? "");
    this.db.query("DELETE FROM workspaces WHERE id = ? AND creating = ?").run(row.id, row.creating);
  }

  /** The creation stops and leaves its reservation, as an interrupted one: the next attempt or a delete cleans up. */
  abandon(row: WorkspaceRow) {
    this.mine.delete(row.creating ?? "");
  }

  /** Whether this creation still holds its reservation. */
  holds(row: WorkspaceRow): boolean {
    return this.db.query("SELECT 1 FROM workspaces WHERE id = ? AND creating = ?").get(row.id, row.creating) !== null;
  }

  /**
   * Whether a creation is still running: in this process, or in another one on this machine (fontego-server) that is
   * alive. Otherwise it was interrupted.
   */
  running(row: WorkspaceRow): boolean {
    if (!row.creating) return false;
    if (this.mine.has(row.creating)) return true;
    const pid = Number(row.creating.split(":")[0]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  /** A workspace, archived or not; not one still being created. */
  get(slug: string): WorkspaceRow | null {
    return (this.db.query("SELECT * FROM workspaces WHERE slug = ? AND creating IS NULL").get(slug) as WorkspaceRow | null) ?? null;
  }

  /** Whatever holds an id: a workspace, or a creation that isn't done. */
  find(slug: string): WorkspaceRow | null {
    return (this.db.query("SELECT * FROM workspaces WHERE slug = ?").get(slug) as WorkspaceRow | null) ?? null;
  }

  /** Creations that aren't done: still running, or interrupted. */
  unfinished(): Array<WorkspaceRow & { running: boolean }> {
    const rows = this.db.query("SELECT * FROM workspaces WHERE creating IS NOT NULL ORDER BY slug").all() as WorkspaceRow[];
    return rows.map((r) => ({ ...r, running: this.running(r) }));
  }

  update(slug: string, fields: WorkspaceFields) {
    const ws = this.get(slug);
    if (!ws) return;
    this.db
      .query("UPDATE workspaces SET name = ?, description = ?, category = ?, icon = ?, tags = ?, instructions = ? WHERE id = ?")
      .run(
        fields.name ?? ws.name,
        fields.description ?? ws.description,
        fields.category ?? ws.category,
        fields.icon === undefined ? ws.icon : fields.icon,
        fields.tags === undefined ? ws.tags : JSON.stringify(fields.tags),
        fields.instructions === undefined ? ws.instructions : JSON.stringify(fields.instructions),
        ws.id,
      );
  }

  /**
   * Adds a tag (as kept) at the end of a workspace's tags, unless it has it or has MAX_TAGS already. Read and written
   * in one transaction, so two people adding at once both get theirs.
   */
  addTag(id: number, tag: string): TagAdded {
    return this.db
      .transaction((): TagAdded => {
        const row = this.db.query("SELECT tags FROM workspaces WHERE id = ?").get(id) as Pick<WorkspaceRow, "tags"> | null;
        const tags = row ? tagsOf(row) : [];
        if (tags.includes(tag)) return "had";
        if (tags.length >= MAX_TAGS) return "full";
        this.db.query("UPDATE workspaces SET tags = ? WHERE id = ?").run(JSON.stringify([...tags, tag]), id);
        return "added";
      })
      .immediate();
  }

  /** Takes a tag away from a workspace's tags; false when it didn't have it. */
  removeTag(id: number, tag: string): boolean {
    return this.db
      .transaction((): boolean => {
        const row = this.db.query("SELECT tags FROM workspaces WHERE id = ?").get(id) as Pick<WorkspaceRow, "tags"> | null;
        const tags = row ? tagsOf(row) : [];
        if (!tags.includes(tag)) return false;
        this.db.query("UPDATE workspaces SET tags = ? WHERE id = ?").run(JSON.stringify(tags.filter((t) => t !== tag)), id);
        return true;
      })
      .immediate();
  }

  /**
   * Every tag of this Fontego, archived workspaces included (a server admin's view): how many workspaces have each and
   * how many of those are archived. One query, in no particular order.
   */
  tagUse(): Array<{ name: string; workspaces: number; archived: number }> {
    return this.db
      .query(
        `SELECT t.value AS name, COUNT(*) AS workspaces, SUM(w.archived) AS archived
           FROM workspaces w, json_each(w.tags) t
          WHERE w.creating IS NULL AND json_valid(w.tags)
          GROUP BY t.value`,
      )
      .all() as Array<{ name: string; workspaces: number; archived: number }>;
  }

  /**
   * Renames a tag (as kept) in every workspace that has it, archived ones too, where it was in its list; a workspace
   * that has the new one already keeps it once. With `to` null, takes it away from all of them instead. One
   * transaction; returns the workspaces that changed, by id.
   */
  replaceTag(from: string, to: string | null): WorkspaceRow[] {
    if (from === to) return [];
    return this.db
      .transaction((): WorkspaceRow[] => {
        const rows = this.db
          .query(
            `SELECT * FROM workspaces
              WHERE creating IS NULL AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(workspaces.tags) WHERE value = ?)
              ORDER BY slug`,
          )
          .all(from) as WorkspaceRow[];
        const update = this.db.query("UPDATE workspaces SET tags = ? WHERE id = ?");
        for (const row of rows) {
          const tags = tagsOf(row).flatMap((t) => (t !== from ? [t] : to === null ? [] : [to]));
          update.run(JSON.stringify([...new Set(tags)]), row.id);
        }
        return rows;
      })
      .immediate();
  }

  /** Who reads any of these workspaces now (readerIds for many, in one query): their members, and every server admin. */
  readerIdsOf(workspaceIds: number[]): Set<number> {
    const rows = this.db
      .query(
        `SELECT id FROM users WHERE is_admin = 1 AND disabled = 0
         UNION SELECT m.user_id FROM members m JOIN users u ON u.id = m.user_id
          WHERE m.workspace_id IN (SELECT value FROM json_each(?)) AND u.disabled = 0`,
      )
      .all(JSON.stringify(workspaceIds)) as Array<{ id: number }>;
    return new Set(rows.map((r) => r.id));
  }

  /** The workspaces people see in their lists: not the archived ones. */
  list(): WorkspaceRow[] {
    return this.db.query("SELECT * FROM workspaces WHERE archived = 0 AND creating IS NULL ORDER BY category, slug").all() as WorkspaceRow[];
  }

  /**
   * The workspaces in someone's lists, in one query, with what they may do in each (reach): the ones they are a member
   * of, or every one for a server admin (as admin), and for a token only those in its scope. Archived ones only with
   * `archived` and only for a server admin, the one who still lists them. `slugs` keeps only those.
   */
  visibleTo(viewer: Viewer, opts: { archived?: boolean; slugs?: string[] } = {}): Array<WorkspaceRow & { role: Role; person: Role }> {
    const r = reach(viewer);
    return this.db
      .query(
        `SELECT w.*, ${r.role} AS role, ${r.person} AS person FROM workspaces w ${r.join}
          WHERE w.creating IS NULL AND ${r.reaches} AND (w.archived = 0 OR ($reach_admin AND $archived))
            AND ($slugs IS NULL OR w.slug IN (SELECT value FROM json_each($slugs)))
          ORDER BY w.archived, w.category, w.slug`,
      )
      .all({ ...r.args, $archived: opts.archived ? 1 : 0, $slugs: opts.slugs ? JSON.stringify(opts.slugs) : null }) as Array<WorkspaceRow & { role: Role; person: Role }>;
  }

  /**
   * The ids of the workspaces a person may give a credential with a scope (a token they make, an app they connect):
   * ones they are a member of, not archived, as they themselves are, never as a server admin. One that isn't theirs
   * is the 404 of anyone who isn't a member: nothing tells them it exists.
   */
  givableIds(userId: number, slugs: string[]): number[] {
    const theirs = this.visibleTo({ user: { id: userId, isAdmin: false }, scope: null }, { slugs });
    const missing = slugs.find((slug) => !theirs.some((w) => w.slug === slug));
    if (missing) throw noWorkspace(missing);
    return theirs.map((w) => w.id);
  }

  /**
   * What someone may do in one workspace through a credential (reach): `role`, capped for a token; `person`, their
   * own role, to tell "you can't" from "this token can't". Null when it doesn't reach it: not a member, or out of a
   * token's scope; to them it doesn't exist. Archived ones too: members still read them.
   */
  roleIn(viewer: Viewer, row: WorkspaceRow): { role: Role; person: Role } | null {
    const r = reach(viewer);
    const found = this.db
      .query(`SELECT ${r.person} AS person, ${r.role} AS role FROM workspaces w ${r.join} WHERE w.id = $id AND ${r.reaches}`)
      .get({ ...r.args, $id: row.id }) as { person: Role; role: Role } | null;
    return found ?? null;
  }

  /**
   * The most someone may do in any workspace of their lists through a credential (reach): admin, editor, reader, or
   * null when they reach none. One query, for what the MCP shows them (a reader isn't offered tools that write).
   */
  topRole(viewer: Viewer): Role | null {
    const r = reach(viewer);
    const found = this.db
      .query(
        `SELECT MAX(CASE role WHEN 'admin' THEN 3 WHEN 'editor' THEN 2 WHEN 'reader' THEN 1 END) AS rank
           FROM (SELECT ${r.role} AS role FROM workspaces w ${r.join} WHERE w.creating IS NULL AND w.archived = 0 AND ${r.reaches})`,
      )
      .get(r.args) as { rank: number | null };
    return found.rank === 3 ? "admin" : found.rank === 2 ? "editor" : found.rank === 1 ? "reader" : null;
  }

  /** Every workspace, archived ones too, for server admins. */
  listAll(): WorkspaceRow[] {
    return this.db.query("SELECT * FROM workspaces WHERE creating IS NULL ORDER BY archived, category, slug").all() as WorkspaceRow[];
  }

  /**
   * The workspaces someone can read, in one query (reach): a server admin, every one; anyone else, those they are a
   * member of; a token, those in its scope. Archived ones only when asked for, and then a member's too: they can still
   * read it (the activity's archived=1), although no list but a server admin's shows it (visibleTo).
   */
  readableBy(viewer: Viewer, archived: boolean): WorkspaceRow[] {
    const r = reach(viewer);
    return this.db
      .query(`SELECT w.* FROM workspaces w ${r.join} WHERE w.creating IS NULL AND ${r.reaches}${archived ? "" : " AND w.archived = 0"} ORDER BY w.slug`)
      .all(r.args) as WorkspaceRow[];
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

  /** Gives someone a role in a workspace; never leaves it without an admin (keepsAnAdmin). */
  setMember(workspaceId: number, userId: number, role: Role) {
    this.db
      .transaction(() => {
        this.keepsAnAdmin(workspaceId, userId, role);
        this.db
          .query("INSERT INTO members (workspace_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role")
          .run(workspaceId, userId, role);
      })
      .immediate();
  }

  /** Takes someone out of a workspace, never its last admin (keepsAnAdmin); whether they were in it. */
  removeMember(workspaceId: number, userId: number): boolean {
    return this.db
      .transaction(() => {
        this.keepsAnAdmin(workspaceId, userId, null);
        return this.db.query("DELETE FROM members WHERE workspace_id = ? AND user_id = ?").run(workspaceId, userId).changes > 0;
      })
      .immediate();
  }

  /**
   * A workspace always keeps an admin who can sign in, as the server keeps its last admin: the only one can't be
   * taken out (`role` null) nor given a lower role, until someone else is an admin too. An admin whose account is
   * disabled counts for nothing, either way: they couldn't manage it anyway. Removing or disabling an account is a
   * server admin's, who manages every workspace, so it is not held back by this.
   */
  private keepsAnAdmin(workspaceId: number, userId: number, role: Role | null) {
    if (role === "admin") return;
    const admins = this.db
      .query("SELECT m.user_id AS id FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.role = 'admin' AND u.disabled = 0")
      .all(workspaceId) as Array<{ id: number }>;
    if (admins.length !== 1 || admins[0]!.id !== userId) return;
    const { slug, email } = this.db
      .query("SELECT w.slug, u.email FROM workspaces w, users u WHERE w.id = ? AND u.id = ?")
      .get(workspaceId, userId) as { slug: string; email: string };
    throw new ApiError(
      409,
      "last_admin",
      `${email} is the only admin of ${slug}.`,
      `Make someone else its admin first: fontego members set ${slug} EMAIL admin. To close it instead, a server admin archives it: fontego admin workspaces archive ${slug}`,
    );
  }

  /**
   * Who can read a workspace now: its members and the server admins, leaving out anyone disabled. Null when there is
   * no such workspace (or it is still being created). The live streams ask at every event they deliver.
   */
  readerIds(slug: string): Set<number> | null {
    const ws = this.get(slug);
    if (!ws) return null;
    const rows = this.db
      .query(
        `SELECT id FROM users WHERE is_admin = 1 AND disabled = 0
         UNION SELECT m.user_id FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.disabled = 0`,
      )
      .all(ws.id) as Array<{ id: number }>;
    return new Set(rows.map((r) => r.id));
  }

  members(workspaceId: number) {
    return this.db
      .query("SELECT u.id AS userId, u.email, u.name, m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY u.email")
      .all(workspaceId) as Array<{ userId: number; email: string; name: string; role: Role }>;
  }
}

/**
 * Workspaces as the API shows them, with their head and last change: from the commit index, in a few queries for the
 * whole list, and from Git only for one the index hasn't caught up with yet (activity/history.ts).
 */
/**
 * What lists and one workspace say of each. `role` is what the credential asking may do there; `person`, its person's
 * own role, which the answer gives too (`personRole`) when a token or a connected app may do less, so an agent tells
 * its person what they are, not what it is.
 */
export async function workspaceInfos(ctx: Context, items: Array<{ row: WorkspaceRow; role: Role | null; person?: Role }>): Promise<WorkspaceInfo[]> {
  const indexed = ctx.history.heads(items.map((i) => i.row));
  const ends: Array<{ head: string | null; last: Commit | null; writer: GateWriter | null }> = [];
  for (const { row } of items) {
    const known = indexed.get(row.id);
    if (known) {
      ends.push({ head: known.head, last: known.last && commitOf(known.last, false), writer: known.last && writerOfRow(known.last) });
      continue;
    }
    // One at a time: right after a start, before the catch-up has checked them, that may be many of them
    const head = await ctx.repos.head(row.slug);
    const last = head ? ((await ctx.repos.log(row.slug, { rev: head, limit: 1 }))[0] ?? null) : null;
    ends.push({ head, last, writer: last ? (gateWriters(ctx.db, row.slug, [last]).get(last.commit) ?? null) : null });
  }
  const changed = ends.filter((e) => e.last);
  const by = whoMade(ctx.db, changed.map((e) => ({ writer: e.writer, authorEmail: e.last!.author.email })));
  const byCommit = new Map(changed.map((e, i) => [e, by[i]!]));
  return items.map(({ row, role, person }, i) => {
    const { head, last } = ends[i]!;
    const lastChange = last ? lastChangeOf(last, byCommit.get(ends[i]!)!) : null;
    const who = lastChange?.by.user;
    return {
      slug: row.slug,
      name: row.name,
      description: row.description,
      category: row.category,
      createdAt: row.created_at,
      head,
      role,
      ...(person && person !== role ? { personRole: person } : {}),
      updatedAt: last?.date ?? null,
      updatedBy: last ? (who ? who.name || who.email : last.author.name || last.author.email) : null,
      lastChange,
      ...(row.archived && row.archived_at ? { archivedAt: row.archived_at } : {}),
      icon: iconOf(row),
      tags: tagsOf(row),
      instructions: instructionsOf(row),
    };
  });
}

/** One workspace as the API shows it, with its head and last change. */
export async function workspaceInfo(ctx: Context, row: WorkspaceRow, role: Role | null, person?: Role): Promise<WorkspaceInfo> {
  return (await workspaceInfos(ctx, [{ row, role, person }]))[0]!;
}
