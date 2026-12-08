// Who is who, for the people who use this Fontego: the directory everyone signed in sees (GET /people), one person's
// page, their photo, a workspace's members, and the list of accounts server admins manage. What each one may see is
// decided here, in one place (`sees`):
//
// - a session (a browser or a CLI signed in as its person) sees every account that isn't disabled: its name, email
//   and whether it is a server admin, and the workspaces it shares with them (not archived), with its role in each.
//   Never a workspace they aren't in.
// - a token or a connected app (a credential with a scope) sees only the people of the workspaces it reaches (their
//   members, not archived) and its own person (Joel, 2026-11-29): to it, anyone else is someone who doesn't exist,
//   the same 404. A server admin's is no server admin, so the same holds for theirs. The workspaces shown are only
//   those of its scope.
// - a server admin's session sees every account, with its status and last activity, and all its workspaces, archived
//   ones too.
// - whoever reads a workspace sees its members' status and last activity. What a workspace shows every reader alike
//   (its members, who made each change, who wrote in a conversation, who is in it now) is the workspace's, not the
//   directory's: a token that reads it sees it as any reader does.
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

/**
 * Who the viewer sees, as a condition on `users u` with its arguments: the rule at the top of this file, for every
 * answer that looks people up (the directory, one person, a photo, a person named in a filter or a member to add).
 * Disabled accounts are only for a server admin's session: for anyone else they don't exist. A token or a connected
 * app sees its own person and the members of the workspaces it reaches (reach), not archived; one non-correlated
 * subquery, whatever the number of people.
 */
function sees(viewer: Principal): { where: string; args: Record<string, string | number | null> } {
  if (viewer.user.isAdmin) return { where: "1", args: {} };
  if (viewer.scope === null) return { where: "u.disabled = 0", args: {} };
  const r = reach(viewer);
  return {
    where: `u.disabled = 0 AND (u.id = $reach_viewer OR u.id IN (
      SELECT x.user_id FROM members x JOIN workspaces w ON w.id = x.workspace_id ${r.join}
       WHERE w.creating IS NULL AND w.archived = 0 AND ${r.reaches}))`,
    args: r.args,
  };
}

/** The account a path or a filter names: by id when it is only digits, else by email (an email always has an @). */
function byRef(ref: string): { where: string; args: Record<string, string | number> } {
  const v = ref.trim();
  return /^\d+$/.test(v) ? { where: "u.id = $id", args: { $id: Number(v) } } : { where: "u.email = $email", args: { $email: v } };
}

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

  /**
   * Someone the viewer may name to filter changes (GET /activity?person=): whom they see (find), or else whoever made
   * a change in the workspaces read (`workspaceIds`), since those changes show that person to the viewer anyway: by
   * their account in the change log, or by their email in a commit from outside, as `whoMade` names authors. So a
   * token can follow someone who has left its workspaces, a session someone disabled, and neither learns of an
   * account they don't see otherwise. One query each.
   */
  writer(viewer: Principal, ref: string, workspaceIds: number[]): { id: number; name: string; email: string } | null {
    const seen = this.find(viewer, ref);
    if (seen || !workspaceIds.length) return seen;
    const named = byRef(ref);
    const found = this.db
      .query(
        `SELECT u.id, u.name, u.email FROM users u
          WHERE ${named.where}
            AND (EXISTS (SELECT 1 FROM commits c WHERE c.user_id = u.id AND c.workspace_id IN (SELECT value FROM json_each($read)))
              OR EXISTS (SELECT 1 FROM commits c WHERE c.author_email = u.email COLLATE NOCASE AND c.user_id IS NULL
                           AND c.workspace_id IN (SELECT value FROM json_each($read))))`,
      )
      .get({ ...named.args, $read: JSON.stringify(workspaceIds) }) as { id: number; name: string; email: string } | null;
    return found ?? null;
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

  /** The accounts the viewer may see (`sees`), all of them or the one named by id or email (byRef). */
  private accounts(viewer: Principal, ref?: string): AccountRow[] {
    const seen = sees(viewer);
    const where = [seen.where];
    const args: Record<string, string | number | null> = { $now: now(), ...seen.args };
    if (ref !== undefined) {
      const named = byRef(ref);
      where.push(named.where);
      Object.assign(args, named.args);
    }
    return this.db.query(`SELECT ${ACCOUNT} FROM users u WHERE ${where.join(" AND ")} ORDER BY u.email`).all(args) as AccountRow[];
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
