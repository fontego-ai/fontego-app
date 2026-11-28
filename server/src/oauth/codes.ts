// OAuth 2.0 codes, for every client of this server (clients.ts):
//
// - the authorization code with PKCE (RFC 7636): a person approves in a signed-in browser, the browser goes back to
//   the client with a code, and the client swaps it, with its PKCE verifier, for what the person gave: a session of
//   the CLI (RFC 8252, back to 127.0.0.1), or a connected app with the scope they chose (apps.ts);
// - the device flow (RFC 8628), for the CLI on a machine without a browser: it shows a short code, the person types it
//   in a browser anywhere, and the CLI, asking again, gets its session.
//
// Codes live minutes and are spent once; a code used twice closes what it gave (RFC 6749 §4.1.2): someone else has
// it. Only their SHA-256 is stored. Every answer that goes back through the browser says who issued it (`iss`,
// RFC 9207), so a client talking to several servers can't be fooled into sending a code to the wrong one.

import type { Database } from "bun:sqlite";
import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Config } from "../config.ts";
import { now, sha256 } from "../db/database.ts";
import type { Sessions, TokenPair } from "../sessions/sessions.ts";
import { MAX_LIVE_APPS, type AppGrant, type AppRow, type Apps, type AppTokens } from "./apps.ts";
import { CLI_CLIENT_ID } from "@fontego/core";
import type { AppClient } from "./clients.ts";
import { isMcpResource, issuerOf } from "./metadata.ts";
import { mcpResource } from "../mcp/resource.ts";

const CODE_SECONDS = 600;
const DEVICE_SECONDS = 600;
export const DEVICE_INTERVAL = 5;
/** Device codes people type: no vowels (no words) and no look-alikes (no 0/O, 1/I/L) */
const USER_CODE_ALPHABET = "BCDFGHJKMNPQRSTVWXZ";

export class OAuthError extends Error {
  /** `code` is the error of RFC 6749 §5.2, RFC 8628 §3.5 or RFC 8707 §2 (invalid_grant, authorization_pending...) */
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** An authorization request once checked (requests.ts): the client, where it goes back, and what it asks for. */
export interface CheckedRequest {
  client: { kind: "cli"; id: string } | ({ kind: "app" } & AppClient);
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  /** What an app asks for; the CLI asks for its session */
  asks: "read" | "write";
  /** What an app's tokens will be for: this server's MCP endpoint */
  resource: string;
}

interface GrantRow {
  id: number;
  kind: "code" | "device";
  client_id: string;
  redirect_uri: string | null;
  code_challenge: string | null;
  machine: string;
  user_id: number | null;
  status: "pending" | "approved" | "denied" | "used";
  created_at: string;
  expires_at: string;
  polled_at: string | null;
  resource: string | null;
  /** For an app: what the person gave it and whether it renews (Decision), as JSON */
  decision: string | null;
  client_name: string | null;
  session_id: number | null;
  app_id: number | null;
}

/** What a code for an app holds besides the code itself */
interface Decision extends AppGrant {
  refresh: boolean;
}

/** What swapping a code gave */
export type Exchanged = { kind: "cli"; sessionId: number; tokens: TokenPair } | { kind: "app"; app: AppRow; tokens: AppTokens };

const clean = (machine: string | undefined) => (machine ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) || "a computer";
const normalizeUserCode = (code: string) => code.toUpperCase().replace(/[^A-Z]/g, "");
const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const minutes = (n: number) => new Date(Date.now() + n * 1000).toISOString();

/** Where the browser goes back: the client's address with these parameters, and who issued them (RFC 9207). */
export function answerUrl(redirectUri: string, params: Record<string, string | undefined>, issuer: string): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries({ ...params, iss: issuer })) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

export class Codes {
  constructor(
    private readonly db: Database,
    private readonly sessions: Sessions,
    private readonly apps: Apps,
    private readonly config: Config,
  ) {}

  private answer(r: CheckedRequest, params: Record<string, string | undefined>) {
    return answerUrl(r.redirectUri, { ...params, state: r.state }, issuerOf(this.config));
  }

  /** The person approved: a code for the client, in the address back to it. */
  private approve(r: CheckedRequest, userId: number, more: { machine?: string; decision?: Decision; name?: string }): string {
    this.forgetOld();
    const code = randomBytes(32).toString("base64url");
    this.db
      .query(
        `INSERT INTO oauth_grants (kind, hash, client_id, redirect_uri, code_challenge, machine, user_id, status, created_at, expires_at, resource, decision, client_name)
         VALUES ('code', ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?)`,
      )
      .run(
        sha256(code),
        r.client.id,
        r.redirectUri,
        r.codeChallenge,
        more.machine === undefined ? "" : clean(more.machine),
        userId,
        now(),
        minutes(CODE_SECONDS),
        more.decision ? r.resource : null,
        more.decision ? JSON.stringify(more.decision) : null,
        more.name ?? null,
      );
    return this.answer(r, { code });
  }

  /** The person connects the CLI of a machine: its code, for a session. */
  approveCli(r: CheckedRequest, userId: number, machine: string | undefined): string {
    return this.approve(r, userId, { machine: machine ?? "" });
  }

  /** The person connects an app, with what they give it. */
  approveApp(r: CheckedRequest & { client: { kind: "app" } }, userId: number, grant: AppGrant): string {
    return this.approve(r, userId, { decision: { ...grant, refresh: r.client.refresh }, name: r.client.name });
  }

  /** The person said no: the address back says so. */
  deny(r: CheckedRequest): string {
    return this.answer(r, { error: "access_denied", error_description: "The person didn't allow it." });
  }

  /**
   * Refuses every code of a person that wasn't swapped yet (their account was disabled): one approved minutes ago
   * must not open a session or connect an app afterwards, nor once the account is enabled again.
   */
  denyAll(userId: number) {
    this.db.query("UPDATE oauth_grants SET status = 'denied' WHERE user_id = ? AND status IN ('pending', 'approved')").run(userId);
  }

  /** Whether a person may still be given what a code opens: their account exists and isn't disabled */
  private open(userId: number | null): boolean {
    const u = userId === null ? null : (this.db.query("SELECT disabled FROM users WHERE id = ?").get(userId) as { disabled: number } | null);
    return !!u && u.disabled === 0;
  }

  /** Codes that expired a day ago are no use to anyone: they go, so asking for codes can't grow the database. */
  private forgetOld() {
    this.db.query("DELETE FROM oauth_grants WHERE expires_at < ?").run(new Date(Date.now() - 86_400_000).toISOString());
  }

  /**
   * Swaps an authorization code, with the PKCE verifier, for what the person gave: a session of the CLI or a connected
   * app. The code must come from the same client, with the same address back, its PKCE verifier and, for an app, for
   * the same resource. A code used before, sent again with all of that, closes what it gave: whoever swapped it first
   * had the verifier too. Without it, a code seen in a log or a history can't close anything.
   */
  exchangeCode(p: { code: string; codeVerifier: string; redirectUri: string; clientId: string; resource?: string }): Exchanged {
    const g = this.db.query("SELECT * FROM oauth_grants WHERE hash = ? AND kind = 'code'").get(sha256(p.code)) as GrantRow | null;
    const bad = new OAuthError("invalid_grant", "The code is not valid: it expired, was already used, or doesn't match.");
    const matches = !!g && g.client_id === p.clientId && g.redirect_uri === p.redirectUri && !!g.code_challenge && s256(p.codeVerifier) === g.code_challenge;
    if (g?.status === "used") {
      if (matches && g.session_id !== null) this.sessions.revoke(g.session_id, "its authorization code was used twice");
      if (matches && g.app_id !== null) this.apps.revoke(g.app_id, "its authorization code was used twice");
      throw bad;
    }
    if (!g || g.status !== "approved" || g.expires_at < now() || !matches || !this.open(g.user_id)) throw bad;
    const decision = g.decision ? (JSON.parse(g.decision) as Decision) : null;
    if (decision && p.resource !== undefined && !(isMcpResource(this.config, p.resource) && g.resource === mcpResource(this.config))) {
      throw new OAuthError("invalid_target", "This code was given for another resource: this server's MCP endpoint.");
    }
    return this.db.transaction((): Exchanged => {
      if (this.db.query("UPDATE oauth_grants SET status = 'used' WHERE id = ? AND status = 'approved'").run(g.id).changes !== 1) throw bad;
      if (!decision) {
        const { session, tokens } = this.sessions.openCli(g.user_id!, g.machine);
        this.db.query("UPDATE oauth_grants SET session_id = ? WHERE id = ?").run(session.id, g.id);
        return { kind: "cli", sessionId: session.id, tokens };
      }
      // A person who reached the most apps since approving this one: the client hears it in OAuth's words
      if (!this.apps.hasRoom(g.user_id!)) throw new OAuthError("access_denied", `Its person already has ${MAX_LIVE_APPS} connected apps: they must disconnect one first.`);
      const { app, tokens } = this.apps.open(
        g.user_id!,
        { clientId: g.client_id, name: g.client_name ?? new URL(g.client_id).host, redirectUri: g.redirect_uri!, refresh: decision.refresh, resource: g.resource! },
        decision,
      );
      this.db.query("UPDATE oauth_grants SET app_id = ? WHERE id = ?").run(app.id, g.id);
      return { kind: "app", app, tokens };
    })();
  }

  // --- device flow: the CLI only ---

  private checkCli(clientId: string) {
    if (clientId !== CLI_CLIENT_ID) throw new OAuthError("invalid_client", `Only the fontego CLI uses the device flow here, not "${clientId.slice(0, 200)}".`, 401);
  }

  startDevice(p: { clientId: string; machine?: string }): { deviceCode: string; userCode: string; expiresIn: number; interval: number } {
    this.checkCli(p.clientId);
    this.forgetOld();
    const deviceCode = randomBytes(32).toString("base64url");
    const raw = Array.from({ length: 8 }, () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)]).join("");
    this.db
      .query(
        `INSERT INTO oauth_grants (kind, hash, user_code_hash, client_id, machine, status, created_at, expires_at)
         VALUES ('device', ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(sha256(deviceCode), sha256(raw), p.clientId, clean(p.machine), now(), minutes(DEVICE_SECONDS));
    return { deviceCode, userCode: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresIn: DEVICE_SECONDS, interval: DEVICE_INTERVAL };
  }

  private pendingDevice(userCode: string): GrantRow {
    const g = this.db.query("SELECT * FROM oauth_grants WHERE user_code_hash = ? AND kind = 'device'").get(sha256(normalizeUserCode(userCode))) as GrantRow | null;
    if (!g || g.status !== "pending" || g.expires_at < now()) {
      throw new OAuthError("invalid_code", "That code doesn't work: it was mistyped, already used, or more than ten minutes old.", 404);
    }
    return g;
  }

  /** What a device code is asking for, to show the person before they approve. */
  deviceInfo(userCode: string): { machine: string; requestedAt: string; expiresAt: string } {
    const g = this.pendingDevice(userCode);
    return { machine: g.machine, requestedAt: g.created_at, expiresAt: g.expires_at };
  }

  decideDevice(userCode: string, userId: number, approve: boolean) {
    const g = this.pendingDevice(userCode);
    this.db.query("UPDATE oauth_grants SET status = ?, user_id = ? WHERE id = ? AND status = 'pending'").run(approve ? "approved" : "denied", userId, g.id);
  }

  /** The CLI asks again whether its device code was approved (RFC 8628 §3.4). */
  pollDevice(p: { deviceCode: string; clientId: string }): { tokens: TokenPair; sessionId: number } {
    this.checkCli(p.clientId);
    const g = this.db.query("SELECT * FROM oauth_grants WHERE hash = ? AND kind = 'device'").get(sha256(p.deviceCode)) as GrantRow | null;
    if (!g || g.client_id !== p.clientId) throw new OAuthError("invalid_grant", "Unknown device code.");
    if (g.expires_at < now()) throw new OAuthError("expired_token", "The code expired: start again.");
    const last = g.polled_at ? new Date(g.polled_at).getTime() : 0;
    this.db.query("UPDATE oauth_grants SET polled_at = ? WHERE id = ?").run(now(), g.id);
    if (g.status === "denied") throw new OAuthError("access_denied", "The connection was refused in the browser.");
    if (g.status === "used") throw new OAuthError("invalid_grant", "This code was already used.");
    if (g.status === "approved" && !this.open(g.user_id)) throw new OAuthError("access_denied", "The account that approved it can't sign in.");
    if (g.status === "pending") {
      if (Date.now() - last < (DEVICE_INTERVAL - 1) * 1000) throw new OAuthError("slow_down", `Ask at most every ${DEVICE_INTERVAL} seconds.`);
      throw new OAuthError("authorization_pending", "Waiting for the person to approve it in the browser.");
    }
    if (this.db.query("UPDATE oauth_grants SET status = 'used' WHERE id = ? AND status = 'approved'").run(g.id).changes !== 1) {
      throw new OAuthError("invalid_grant", "This code was already used.");
    }
    const { session, tokens } = this.sessions.openCli(g.user_id!, g.machine);
    this.db.query("UPDATE oauth_grants SET session_id = ? WHERE id = ?").run(session.id, g.id);
    return { tokens, sessionId: session.id };
  }
}
