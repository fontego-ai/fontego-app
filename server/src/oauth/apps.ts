// Connected apps: what a person gives an app that asks to connect through OAuth (an MCP client such as claude.ai or
// Claude Code), on the consent page of the web app (2026-11-22).
//
// An app reaches what a token would: every workspace of its person (now and later) or a list of them, only reading
// unless it also writes; in each, never more than its person can, and never managing it (workspaces.ts, reach). It
// never acts as a server admin nor touches anyone's account. It always ends (a year at most, as a token), and its
// tokens work only on the MCP endpoint it was given for (its resource): an access token of an hour, and a refresh
// token swapped on every use, which used twice closes the app. Its person sees and disconnects it in Your account, and
// a server admin sees and disconnects everyone's.

import type { Database } from "bun:sqlite";
import type { AdminApp, AppInfo, PersonRef, TokenScope } from "@fontego/core";
import { now } from "../db/database.ts";
import { nextId } from "../db/ids.ts";
import { ApiError, notFound } from "../errors.ts";
import type { Principal } from "../identity.ts";
import { RotatingSecrets } from "../sessions/secrets.ts";
import { isLoopback } from "./clients.ts";

/** What an app's secrets start with: told apart from a session's and a token's before anything is looked up */
export const APP_PREFIX = { access: "fontego_mcp_at_", refresh: "fontego_mcp_rt_" } as const;
type AppSecret = keyof typeof APP_PREFIX;

/** An app's access token lives an hour, never past the app's end */
export const APP_ACCESS_SECONDS = 3600;
/** Connected apps that still work, at most, per person (as tokens) */
export const MAX_LIVE_APPS = 50;
/** last_used_at is written at most this often, as a token's */
const TOUCH_MS = 60_000;
const DAY_MS = 86_400_000;

export interface AppRow {
  id: number;
  user_id: number;
  client_id: string;
  name: string;
  redirect_uri: string;
  resource: string;
  access: "read" | "write";
  all_workspaces: number;
  refresh: number;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
  revoked_at: string | null;
  revoke_reason: string | null;
}

/** What the person gave an app on the consent page: its workspaces by id (or all), whether it writes, for how long */
export interface AppGrant {
  workspaceIds: number[] | null;
  access: "read" | "write";
  days: number;
}

/** The app, as the authorization code says it: who it is, where it went back, whether it renews, and for what */
export interface AppOpening {
  clientId: string;
  name: string;
  redirectUri: string;
  refresh: boolean;
  resource: string;
}

/** What an app gets at the token endpoint: an access token, maybe a new refresh token, and its scope in OAuth's words */
export interface AppTokens {
  accessToken: string;
  expiresIn: number;
  refreshToken: string | null;
  scope: string;
}

/** A row with its person and its workspaces' ids as they are now, from one query */
interface ListedRow extends AppRow {
  u_email: string;
  u_name: string;
  slugs: string;
}

const LISTED = `SELECT a.*, u.email AS u_email, u.name AS u_name,
    (SELECT json_group_array(w.slug) FROM app_workspaces aw JOIN workspaces w ON w.id = aw.workspace_id WHERE aw.app_id = a.id) AS slugs
  FROM apps a JOIN users u ON u.id = a.user_id`;

/** Still works: not disconnected, not ended */
const LIVE = "a.revoked_at IS NULL AND a.expires_at > ?";

/** "read", or "read write": what an app was given, in OAuth's scope words */
export const scopeWords = (access: "read" | "write") => (access === "write" ? "read write" : "read");

const scopeOf = (r: ListedRow): TokenScope => ({ workspaces: r.all_workspaces ? "all" : (JSON.parse(r.slugs) as string[]).sort(), access: r.access });

function info(r: ListedRow): AppInfo {
  return {
    id: r.id,
    name: r.name,
    client: r.client_id,
    host: new URL(r.client_id).host,
    redirectHost: isLoopback(r.redirect_uri) ? null : new URL(r.redirect_uri).host,
    scope: scopeOf(r),
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    lastUsedAt: r.last_used_at,
  };
}

export class Apps {
  private readonly secrets: RotatingSecrets<AppSecret>;

  constructor(private readonly db: Database) {
    this.secrets = new RotatingSecrets(db, { table: "app_secrets", owner: "app_id" }, APP_PREFIX);
  }

  /** Which of an app's secrets a value looks like, if any. */
  secretKind(value: string): AppSecret | null {
    return this.secrets.kindOf(value);
  }

  get(id: number): AppRow | null {
    return (this.db.query("SELECT * FROM apps WHERE id = ?").get(id) as AppRow | null) ?? null;
  }

  /** How many of someone's apps still work. */
  liveCount(userId: number): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM apps a WHERE a.user_id = ? AND " + LIVE).get(userId, now()) as { n: number }).n;
  }

  /** Whether a person may have another app (fewer than the 50 that still work). */
  hasRoom(userId: number): boolean {
    return this.liveCount(userId) < MAX_LIVE_APPS;
  }

  /** Says, before an app is approved, that its person can't have another (the 50 that still work). */
  checkRoom(userId: number) {
    if (!this.hasRoom(userId)) {
      throw new ApiError(
        409,
        "too_many_apps",
        `You have ${MAX_LIVE_APPS} connected apps that still work, the most there can be.`,
        "Disconnect one you no longer use, in Your account or with `fontego account apps disconnect ID`.",
      );
    }
  }

  /**
   * Connects an app for a person, as the authorization code says, and gives it its first tokens. Run inside the
   * transaction that spends the code, so a code makes one app at most, after hasRoom.
   */
  open(userId: number, app: AppOpening, grant: AppGrant): { app: AppRow; tokens: AppTokens } {
    const at = now();
    const expires = new Date(Date.parse(at) + grant.days * DAY_MS).toISOString();
    const r = this.db
      .query(
        `INSERT INTO apps (id, user_id, client_id, name, redirect_uri, resource, access, all_workspaces, refresh, created_at, expires_at)
         VALUES (${nextId("apps")}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, app.clientId, app.name, app.redirectUri, app.resource, grant.access, grant.workspaceIds ? 0 : 1, app.refresh ? 1 : 0, at, expires);
    const id = Number(r.lastInsertRowid);
    const add = this.db.query("INSERT INTO app_workspaces (app_id, workspace_id) VALUES (?, ?)");
    for (const w of grant.workspaceIds ?? []) add.run(id, w);
    const row = this.get(id)!;
    return { app: row, tokens: this.tokens(row) };
  }

  /**
   * A new access token (and refresh token, when the app renews) for an app that still works; `parent`: the refresh
   * token they were given for, when renewing.
   */
  private tokens(app: AppRow, parent: string | null = null): AppTokens {
    const end = Math.min(Date.now() + APP_ACCESS_SECONDS * 1000, Date.parse(app.expires_at));
    return {
      accessToken: this.secrets.issue(app.id, "access", new Date(end).toISOString(), parent),
      expiresIn: Math.max(1, Math.floor((end - Date.now()) / 1000)),
      refreshToken: app.refresh ? this.secrets.issue(app.id, "refresh", null, parent) : null,
      scope: scopeWords(app.access),
    };
  }

  isActive(app: AppRow | null, at = Date.now()): app is AppRow {
    return !!app && !app.revoked_at && Date.parse(app.expires_at) > at;
  }

  /**
   * Swaps an app's refresh token for new tokens, for the client it was given to. Null when it doesn't work (unknown,
   * another client's, the app disconnected or ended), and "scope" when it asks for another scope than it was given
   * (an app's access can't be narrowed on the way: it is what its person chose), both without spending it; "reused"
   * when it had been swapped before (a retry within the grace gets the same tokens again: sessions/secrets.ts), and
   * then the app is closed: one of the two holders isn't the app.
   */
  refresh(refreshToken: string, clientId: string, asks: "read" | "write" | null = null): { app: AppRow; tokens: AppTokens } | "reused" | "scope" | null {
    // Whose it is comes first: a token sent by another client is no use to it, and mustn't spend the app's; nor one
    // asking for another scope than the app was given, which is refused before anything is spent
    const owner = this.secrets.liveOwner(refreshToken, "refresh");
    const before = owner === null ? null : this.get(owner);
    if (!this.isActive(before) || before.client_id !== clientId) return null;
    if (asks !== null && asks !== before.access) return "scope";
    const spent = this.secrets.spend(refreshToken, "refresh");
    if (!spent) return null;
    const app = this.get(spent.owner);
    if (!this.isActive(app)) return null;
    if (spent.reused) {
      this.revoke(app.id, "a refresh token was used twice");
      return "reused";
    }
    // A retry of the same request (sessions/secrets.ts): the same tokens, never a second chain
    if (spent.again !== null) {
      const kept = JSON.parse(spent.again) as Omit<AppTokens, "expiresIn"> & { accessExpiresAt: string };
      const { accessExpiresAt, ...tokens } = kept;
      return { app, tokens: { ...tokens, expiresIn: Math.max(1, Math.floor((Date.parse(accessExpiresAt) - Date.now()) / 1000)) } };
    }
    this.secrets.forgetEnded(app.id, "access");
    this.touch(app.id);
    const tokens = this.tokens(app, spent.parent);
    const { expiresIn, ...kept } = tokens;
    this.secrets.remember(app.id, refreshToken, JSON.stringify({ ...kept, accessExpiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() }));
    return { app, tokens };
  }

  /**
   * Who calls with an app's access token, and what it reaches, if it works and was given for `resource` (the MCP
   * endpoint as this server has it now: an app connected for another address works nowhere). One query, and a write
   * at most once a minute (last_used_at), unless `touch` is false: a call it can't make isn't a use.
   */
  principal(accessToken: string, resource: string, opts: { touch: boolean } = { touch: true }): Principal | null {
    const id = this.secrets.liveOwner(accessToken, "access");
    if (id === null) return null;
    const r = this.db
      .query(
        `SELECT a.*, u.email AS u_email, u.name AS u_name,
            (SELECT json_group_array(aw.workspace_id) FROM app_workspaces aw WHERE aw.app_id = a.id) AS ids,
            (SELECT json_group_array(w.slug) FROM app_workspaces aw JOIN workspaces w ON w.id = aw.workspace_id WHERE aw.app_id = a.id) AS slugs
         FROM apps a JOIN users u ON u.id = a.user_id
         WHERE a.id = ? AND ${LIVE} AND u.disabled = 0`,
      )
      .get(id, now()) as (ListedRow & { ids: string }) | null;
    if (!r || r.resource !== resource) return null;
    if (opts.touch) this.touch(r.id);
    const all = r.all_workspaces === 1;
    return {
      // An app never acts as a server admin, whoever its person is
      user: { id: r.user_id, email: r.u_email, name: r.u_name, isAdmin: false },
      credential: { type: "app", id: r.id, label: r.name, client: r.client_id, expiresAt: r.expires_at, scope: scopeOf(r) },
      scope: { workspaceIds: all ? null : (JSON.parse(r.ids) as number[]), write: r.access === "write" },
    };
  }

  private touch(id: number) {
    const at = now();
    this.db
      .query("UPDATE apps SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR last_used_at <= ?3)")
      .run(at, id, new Date(Date.parse(at) - TOUCH_MS).toISOString());
  }

  /**
   * The app a client asks to close with one of its secrets (RFC 7009): an access token within its hour or a refresh
   * token not spent yet, of that very client. Anything else is nothing: a spent secret seen in a log closes nothing.
   */
  revocableBy(value: string, clientId: string): AppRow | null {
    const id = this.secrets.usableOwner(value);
    const app = id === null ? null : this.get(id);
    return this.isActive(app) && app.client_id === clientId ? app : null;
  }

  /** An app as its person or a server admin sees it, working or not. */
  info(id: number): AppInfo | null {
    const r = this.db.query(`${LISTED} WHERE a.id = ?`).get(id) as ListedRow | null;
    return r ? info(r) : null;
  }

  /** Apps that still work, newest first: of one person, or of everyone (with whose they are). */
  list(userId?: number): AdminApp[] {
    const rows = (
      userId === undefined
        ? this.db.query(`${LISTED} WHERE ${LIVE} ORDER BY a.id DESC`).all(now())
        : this.db.query(`${LISTED} WHERE ${LIVE} AND a.user_id = ? ORDER BY a.id DESC`).all(now(), userId)
    ) as ListedRow[];
    return rows.map((r): AdminApp => ({ ...info(r), user: { email: r.u_email, name: r.u_name } satisfies PersonRef }));
  }

  /**
   * Disconnects an app that still works, at once (`ref`: its id, as a route gives it), and returns its id; of one
   * person only when `userId` says whose. Throws not_found otherwise: someone else's looks the same as one that
   * doesn't exist.
   */
  disconnect(ref: string, reason: string, userId?: number): number {
    const app = /^\d+$/.test(ref) ? this.get(Number(ref)) : null;
    if (!this.isActive(app) || (userId !== undefined && app.user_id !== userId)) {
      throw notFound(
        userId === undefined ? `No connected app ${ref} that still works.` : `No connected app ${ref} of yours that still works.`,
        userId === undefined ? "`fontego admin apps` lists them." : "`fontego account apps` lists yours.",
      );
    }
    this.revoke(app.id, reason);
    return app.id;
  }

  revoke(id: number, reason: string) {
    this.db.query("UPDATE apps SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL").run(now(), reason, id);
  }

  /** Disconnects every app of a person (their account was disabled). */
  revokeAll(userId: number, reason: string) {
    this.db.query("UPDATE apps SET revoked_at = ?, revoke_reason = ? WHERE user_id = ? AND revoked_at IS NULL").run(now(), reason, userId);
  }
}
