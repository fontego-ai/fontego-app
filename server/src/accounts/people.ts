// Who is who, for the people who use this Fontego: the directory everyone signed in sees (GET /people), one person's
// page, a workspace's members, and the list of accounts server admins manage. What each one may see is decided here,
// in one place:
//
// - anyone signed in sees every account that isn't disabled: its name, email and whether it is a server admin, and
//   the workspaces it shares with them (not archived), with its role in each. Never a workspace they aren't in, nor,
//   with a token, one out of its scope (a token is never a server admin).
// - a server admin sees every account, with its status and last activity, and all its workspaces, archived ones too.
// - whoever reads a workspace sees its members' status and last activity.
// - a photo goes with the person: anyone who sees them sees it (photos.ts), except in a workspace's members, where a
//   disabled account shows none, as for everything every reader of a workspace sees alike.
//
// Each answer comes from a fixed number of queries, never one per person or per workspace, and none touches Git.

import type { Database } from "bun:sqlite";
import type { Member, Person, PersonDetail, PersonWorkspace, Role, UserSummary } from "@fontego/core";
import { now } from "../db/database.ts";
import type { Principal } from "../identity.ts";
import type { Sessions } from "../sessions/sessions.ts";
import { accountStatus, userSummary } from "./accounts.ts";
import { reach } from "../workspaces/workspaces.ts";
import { invitationWaiting } from "./links.ts";
import { photoUrl, sharedPhotoUrl } from "./photos.ts";

/** An account with what its status needs, read in the same query */
interface AccountRow {
  id: number;
  email: string;
  name: string;
  is_admin: number;
  disabled: number;
  has_password: number;
  last_active_at: string | null;
  photo: string | null;
  invited: number;
}

const ACCOUNT = `u.id, u.email, u.name, u.is_admin, u.disabled, u.password_hash IS NOT NULL AS has_password, u.last_active_at, u.photo,
  ${invitationWaiting("u.id", "$now")} AS invited`;

interface MembershipRow {
  user_id: number;
  slug: string;
  name: string;
  role: Role;
  archived: number;
  archived_at: string | null;
}

const statusOf = (r: AccountRow) => accountStatus({ disabled: r.disabled === 1, hasPassword: r.has_password === 1, invited: r.invited === 1 });

export class People {
  constructor(
    private readonly db: Database,
    private readonly sessions: Sessions,
  ) {}

  /** Everyone the viewer may see, by email: the directory of GET /people. */
  list(viewer: Principal): Person[] {
    const rows = this.accounts(viewer);
    const memberships = this.memberships(viewer);
    return rows.map((r) => this.person(viewer, r, memberships.get(r.id) ?? []));
  }

  /** One person, by id or email, if the viewer may see them; for a server admin, with their open sessions. */
  get(viewer: Principal, ref: string): PersonDetail | null {
    const r = this.accounts(viewer, ref)[0];
    if (!r) return null;
    const person: PersonDetail = this.person(viewer, r, this.memberships(viewer, r.id).get(r.id) ?? []);
    if (viewer.user.isAdmin) person.sessions = this.sessions.list({ userId: r.id }).map((s) => this.sessions.info(s, viewer.credential));
    return person;
  }

  /** Someone the viewer may see, by id or email, as the directory would show them: for their photo. */
  find(viewer: Principal, ref: string): { id: number; name: string; email: string } | null {
    const r = this.accounts(viewer, ref)[0];
    return r ? { id: r.id, name: r.name, email: r.email } : null;
  }

  /** The accounts server admins manage (GET /admin/users): the same accounts as the directory, as summaries. */
  summaries(viewer: Principal): UserSummary[] {
    return this.accounts(viewer).map((r) => userSummary(r, statusOf(r)));
  }

  /** A workspace's members, by email, with their status and last activity. */
  members(workspaceId: number): Member[] {
    const rows = this.db
      .query(`SELECT ${ACCOUNT}, m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $workspace ORDER BY u.email`)
      .all({ $workspace: workspaceId, $now: now() }) as Array<AccountRow & { role: Role }>;
    return rows.map((r) => ({
      userId: r.id,
      email: r.email,
      name: r.name,
      role: r.role,
      status: statusOf(r),
      lastActiveAt: r.last_active_at,
      photoUrl: sharedPhotoUrl(r),
    }));
  }

  /**
   * The accounts the viewer may see, all of them or the one named by id or email (only digits is an id; an email
   * always has an @). Disabled accounts are only for server admins: for anyone else they don't exist.
   */
  private accounts(viewer: Principal, ref?: string): AccountRow[] {
    const where: string[] = [];
    const args: Record<string, string | number> = { $now: now() };
    if (!viewer.user.isAdmin) where.push("u.disabled = 0");
    if (ref !== undefined) {
      const v = ref.trim();
      if (/^\d+$/.test(v)) (where.push("u.id = $id"), (args.$id = Number(v)));
      else (where.push("u.email = $email"), (args.$email = v));
    }
    return this.db.query(`SELECT ${ACCOUNT} FROM users u ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY u.email`).all(args) as AccountRow[];
  }

  /**
   * Who is in which workspace, as far as the viewer may know: for a server admin, every membership; for anyone else,
   * only in the workspaces they reach themselves (reach: theirs, and for a token only its scope), not archived. Maybe
   * of one person only.
   */
  private memberships(viewer: Principal, userId?: number): Map<number, MembershipRow[]> {
    const where = ["w.creating IS NULL"];
    const args: Record<string, string | number | null> = {};
    if (userId !== undefined) (where.push("m.user_id = $user"), (args.$user = userId));
    if (!viewer.user.isAdmin) {
      const r = reach(viewer);
      where.push("w.archived = 0", `m.workspace_id IN (SELECT w.id FROM workspaces w ${r.join} WHERE ${r.reaches})`);
      Object.assign(args, r.args);
    }
    const rows = this.db
      .query(
        `SELECT m.user_id, w.slug, w.name, m.role, w.archived, w.archived_at
         FROM members m JOIN workspaces w ON w.id = m.workspace_id
         WHERE ${where.join(" AND ")}
         ORDER BY w.archived, w.name COLLATE NOCASE, w.slug`,
      )
      .all(args) as MembershipRow[];
    const out = new Map<number, MembershipRow[]>();
    for (const r of rows) {
      const list = out.get(r.user_id);
      if (list) list.push(r);
      else out.set(r.user_id, [r]);
    }
    return out;
  }

  private person(viewer: Principal, r: AccountRow, memberships: MembershipRow[]): Person {
    const workspaces = memberships.map(
      (m): PersonWorkspace => ({ slug: m.slug, name: m.name, role: m.role, ...(m.archived && m.archived_at ? { archivedAt: m.archived_at } : {}) }),
    );
    // The viewer sees this person, so their photo too: a disabled account only ever reaches a server admin.
    const base: Person = { id: r.id, email: r.email, name: r.name, isAdmin: r.is_admin === 1, photoUrl: photoUrl(r.id, r.photo), workspaces };
    return viewer.user.isAdmin ? { ...base, status: statusOf(r), lastActiveAt: r.last_active_at } : base;
  }
}
