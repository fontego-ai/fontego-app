// Tokens: each person's own, for CI and scripts that run without anyone in front (2026-11-21). Machines and their
// agents don't use them: they sign in as their person with a code (sessions/oauth.ts), and each one is a session.
//
// A token always ends, a year after it is made at the latest. It reaches every workspace of its person (now and
// later) or a list of them, and only reads unless it also writes; in each, never more than its person can, and never
// managing it (workspaces.ts, reach). It doesn't administer the server nor anyone's account, its person's included.
// Only the SHA-256 of each is stored, and its first characters, which aren't secret, to know it by in a list.

import type { Database } from "bun:sqlite";
import { TOKEN_DEFAULT_DAYS, type CreateTokenBody, type NewToken, type PersonRef, type TokenInfo, type z } from "@fontego/core";
import { randomBytes } from "node:crypto";
import { now, sha256 } from "../db/database.ts";
import { nextId } from "../db/ids.ts";
import { ApiError, notFound } from "../errors.ts";
import type { Principal } from "../identity.ts";
import { noWorkspace, type Workspaces } from "../workspaces/workspaces.ts";

/** What a token starts with, so it is told from a session's secrets and a scanner can spot one left in a file */
export const TOKEN_PREFIX = "fontego_pat_";
/** How many of its random characters are kept to know it by (of 43, so 37 stay secret: 220 bits) */
const HINT_CHARS = 6;
/** Tokens that still work, at most, per person */
export const MAX_LIVE_TOKENS = 50;
/** last_used_at is written at most this often, like users.last_active_at */
const TOUCH_MS = 60_000;
/** A token's person is told this long before it ends, by mail, if it has lived at least as long */
export const NOTICE_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;

interface TokenRow {
  id: number;
  user_id: number;
  label: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  expires_at: string;
  access: "read" | "write";
  all_workspaces: number;
  hint: string | null;
  created_by: number | null;
}

/** A row with its person, who made it, and its workspaces' ids as they are now, from one query */
interface ListedRow extends TokenRow {
  u_email: string;
  u_name: string;
  c_email: string | null;
  c_name: string | null;
  slugs: string;
}

const LISTED = `SELECT t.*, u.email AS u_email, u.name AS u_name, c.email AS c_email, c.name AS c_name,
    (SELECT json_group_array(w.slug) FROM token_workspaces tw JOIN workspaces w ON w.id = tw.workspace_id WHERE tw.token_id = t.id) AS slugs
  FROM tokens t JOIN users u ON u.id = t.user_id LEFT JOIN users c ON c.id = t.created_by`;

/** What a call with a token that ended gets: when it ended, and how to make another. */
export const tokenExpired = (endedAt: string) =>
  new ApiError(
    401,
    "token_expired",
    `This token ended on ${endedAt.slice(0, 10)}.`,
    "Make another in Your account in the web app, or with `fontego account tokens create` from a signed-in session.",
  );

function info(r: ListedRow): TokenInfo {
  const createdBy: PersonRef | null = r.created_by !== null && r.created_by !== r.user_id && r.c_email ? { email: r.c_email, name: r.c_name ?? "" } : null;
  return {
    id: r.id,
    name: r.label,
    hint: r.hint,
    scope: { workspaces: r.all_workspaces ? "all" : (JSON.parse(r.slugs) as string[]).sort(), access: r.access },
    createdAt: r.created_at,
    createdBy,
    expiresAt: r.expires_at,
    lastUsedAt: r.last_used_at,
  };
}

export class Tokens {
  constructor(
    private readonly db: Database,
    private readonly workspaces: Workspaces,
  ) {}

  /**
   * Makes a token for someone and returns it with its secret, the only time anyone sees it. Its workspaces must be
   * ones the person is a member of (not archived): what a token of theirs could reach. `by` is who asks: the person
   * themselves, a server admin, or null on the server's own machine (fontego-server).
   */
  issue(userId: number, req: z.output<typeof CreateTokenBody>, by: number | null): NewToken {
    let workspaceIds: number[] | null = null;
    if (!req.all) {
      const wanted = req.workspaces ?? [];
      const theirs = this.workspaces.visibleTo({ user: { id: userId, isAdmin: false }, scope: null }, { slugs: wanted });
      const missing = wanted.find((slug) => !theirs.some((w) => w.slug === slug));
      if (missing) throw noWorkspace(missing);
      workspaceIds = theirs.map((w) => w.id);
    }
    const random = randomBytes(32).toString("base64url");
    const token = TOKEN_PREFIX + random;
    const at = now();
    const expires = new Date(Date.parse(at) + (req.expiresInDays ?? TOKEN_DEFAULT_DAYS) * DAY_MS).toISOString();
    const id = this.db
      .transaction(() => {
        // Counted in the same transaction, so two at once can't both pass the limit
        if (this.liveCount(userId) >= MAX_LIVE_TOKENS) {
          throw new ApiError(
            409,
            "too_many_tokens",
            `${by === userId ? "You have" : "They have"} ${MAX_LIVE_TOKENS} tokens that still work, the most there can be.`,
            "Revoke one that is no longer used: `fontego account tokens revoke ID` (a server admin: `fontego admin tokens revoke ID`).",
          );
        }
        const r = this.db
          .query(
            `INSERT INTO tokens (id, user_id, hash, label, created_at, expires_at, access, all_workspaces, hint, created_by)
             VALUES (${nextId("tokens")}, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(userId, sha256(token), req.name, at, expires, req.access ?? "read", workspaceIds ? 0 : 1, TOKEN_PREFIX + random.slice(0, HINT_CHARS), by);
        const tokenId = Number(r.lastInsertRowid);
        const add = this.db.query("INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)");
        for (const w of workspaceIds ?? []) add.run(tokenId, w);
        return tokenId;
      })
      .immediate();
    return { ...this.info(id)!, token };
  }

  /** A token as its person or an admin sees it, working or not. */
  info(id: number): TokenInfo | null {
    const r = this.db.query(`${LISTED} WHERE t.id = ?`).get(id) as ListedRow | null;
    return r ? info(r) : null;
  }

  /** Tokens that still work, newest first: of one person, or of everyone (with whose they are). */
  list(userId?: number): Array<TokenInfo & { user: PersonRef }> {
    const rows = (
      userId === undefined
        ? this.db.query(`${LISTED} WHERE t.revoked_at IS NULL AND t.expires_at > ? ORDER BY t.id DESC`).all(now())
        : this.db.query(`${LISTED} WHERE t.revoked_at IS NULL AND t.expires_at > ? AND t.user_id = ? ORDER BY t.id DESC`).all(now(), userId)
    ) as ListedRow[];
    return rows.map((r) => ({ ...info(r), user: { email: r.u_email, name: r.u_name } }));
  }

  /** How many of someone's tokens still work. */
  liveCount(userId: number): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?").get(userId, now()) as { n: number }).n;
  }

  /** Whose a token is, if it still works (not revoked, not ended). */
  ownerOfLive(id: number): number | null {
    const r = this.db.query("SELECT user_id FROM tokens WHERE id = ? AND revoked_at IS NULL AND expires_at > ?").get(id, now()) as { user_id: number } | null;
    return r?.user_id ?? null;
  }

  /**
   * Revokes a token that still works, at once (`ref`: its id, as a route gives it), and returns its id; of one person
   * only when `userId` says whose. Throws not_found otherwise: someone else's looks the same as one that doesn't exist.
   */
  revoke(ref: string, userId?: number): number {
    const id = /^\d+$/.test(ref) ? Number(ref) : null;
    const owner = id === null ? null : this.ownerOfLive(id);
    if (id === null || owner === null || (userId !== undefined && owner !== userId)) {
      throw notFound(
        userId === undefined ? `No token ${ref} that still works.` : `No token ${ref} of yours that still works.`,
        userId === undefined ? "`fontego admin tokens` lists them." : "`fontego account tokens` lists yours.",
      );
    }
    this.db.query("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), id);
    return id;
  }

  /** Whether a token still works (not revoked, not ended); its person may still be disabled, which the caller checks. */
  isActive(id: number): boolean {
    return this.ownerOfLive(id) !== null;
  }

  /** Revokes every token of a person (disabled). */
  revokeAll(userId: number) {
    this.db.query("UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(now(), userId);
  }

  /**
   * Who calls with this token, and what it reaches, if it works; it also notes that it was used, at most once a
   * minute. One that ended throws 401 token_expired, which says how to make another; anything else that doesn't work
   * (unknown, revoked, its person disabled) is null.
   */
  principal(secret: string): Principal | null {
    const r = this.db
      .query(
        `SELECT t.id, t.label, t.expires_at, t.access, t.all_workspaces, u.id AS user_id, u.email, u.name,
            (SELECT json_group_array(tw.workspace_id) FROM token_workspaces tw WHERE tw.token_id = t.id) AS ids,
            (SELECT json_group_array(w.slug) FROM token_workspaces tw JOIN workspaces w ON w.id = tw.workspace_id WHERE tw.token_id = t.id) AS slugs
         FROM tokens t JOIN users u ON u.id = t.user_id
         WHERE t.hash = ? AND t.revoked_at IS NULL AND u.disabled = 0`,
      )
      .get(sha256(secret)) as
      | { id: number; label: string; expires_at: string; access: "read" | "write"; all_workspaces: number; user_id: number; email: string; name: string; ids: string; slugs: string }
      | null;
    if (!r) return null;
    if (Date.parse(r.expires_at) <= Date.now()) throw tokenExpired(r.expires_at);
    const at = now();
    this.db
      .query("UPDATE tokens SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR last_used_at <= ?3)")
      .run(at, r.id, new Date(Date.parse(at) - TOUCH_MS).toISOString());
    const all = r.all_workspaces === 1;
    return {
      // A token never acts as a server admin, whoever its person is
      user: { id: r.user_id, email: r.email, name: r.name, isAdmin: false },
      credential: {
        type: "token",
        id: r.id,
        label: r.label,
        expiresAt: r.expires_at,
        scope: { workspaces: all ? "all" : (JSON.parse(r.slugs) as string[]).sort(), access: r.access },
      },
      scope: { workspaceIds: all ? null : (JSON.parse(r.ids) as number[]), write: r.access === "write" },
    };
  }

  /**
   * Tokens whose person should hear that they end within a week: still working, not told yet, a week old at least
   * (one that lives a week or less needs no warning), their person not disabled.
   */
  endingSoon(at = Date.now()): Array<{ id: number; userId: number; email: string; name: string; label: string; scope: TokenInfo["scope"]; expiresAt: string }> {
    const rows = this.db
      .query(
        `${LISTED} WHERE t.revoked_at IS NULL AND t.notice_at IS NULL AND u.disabled = 0
           AND t.expires_at > ?1 AND t.expires_at <= ?2 AND t.created_at <= ?3 ORDER BY t.id`,
      )
      .all(new Date(at).toISOString(), new Date(at + NOTICE_MS).toISOString(), new Date(at - NOTICE_MS).toISOString()) as ListedRow[];
    return rows.map((r) => ({ id: r.id, userId: r.user_id, email: r.u_email, name: r.u_name, label: r.label, scope: info(r).scope, expiresAt: r.expires_at }));
  }

  /** Takes the notice of one token for this process; false when another already did (several processes agree). */
  claimNotice(id: number): boolean {
    return this.db.query("UPDATE tokens SET notice_at = ? WHERE id = ? AND notice_at IS NULL").run(now(), id).changes === 1;
  }

  /** Gives a notice back, when it couldn't be sent: the next pass tries again. */
  releaseNotice(id: number) {
    this.db.query("UPDATE tokens SET notice_at = NULL WHERE id = ?").run(id);
  }
}
