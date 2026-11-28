// OAuth 2.0 for native apps, so the CLI signs in through the browser and never sees a password:
//
// - authorization code with PKCE and a loopback redirect (RFC 8252, RFC 7636): the CLI opens the browser, the person
//   approves "connect the CLI of <machine>" in a signed-in browser session, and the browser goes back to the CLI's
//   port on 127.0.0.1 with a code the CLI swaps for its session;
// - the device flow (RFC 8628), for machines without a browser: the CLI shows a short code, the person types it in a
//   browser anywhere, and the CLI, polling, gets its session.
//
// Codes live minutes and are spent once. Only their SHA-256 is stored. The same server will serve other clients later
// (connectors), which is why it is plain OAuth.

import type { Database } from "bun:sqlite";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { now, sha256 } from "../db/database.ts";
import type { Sessions, TokenPair } from "./sessions.ts";

/** The only client for now: the fontego CLI, a public client (no secret), as native apps are. */
export const CLI_CLIENT_ID = "fontego-cli";

const CODE_SECONDS = 600;
const DEVICE_SECONDS = 600;
export const DEVICE_INTERVAL = 5;
/** Device codes people type: no vowels (no words) and no look-alikes (no 0/O, 1/I/L) */
const USER_CODE_ALPHABET = "BCDFGHJKMNPQRSTVWXZ";

export class OAuthError extends Error {
  /** `code` is the error of RFC 6749 §5.2 or RFC 8628 §3.5 (invalid_grant, authorization_pending...) */
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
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
}

export interface Authorization {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state?: string;
  machine?: string;
}

const clean = (machine: string | undefined) => (machine ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) || "a computer";
const normalizeUserCode = (code: string) => code.toUpperCase().replace(/[^A-Z]/g, "");
const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

/** Only loopback addresses, any port: the CLI listens on 127.0.0.1 for the browser to come back (RFC 8252 §7.3). */
export function isLoopbackRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname) && u.port !== "" && !u.username && !u.password;
  } catch {
    return false;
  }
}

export class OAuth {
  constructor(
    private readonly db: Database,
    private readonly sessions: Sessions,
  ) {}

  private checkClient(clientId: string) {
    if (clientId !== CLI_CLIENT_ID) throw new OAuthError("invalid_client", `Unknown client "${clientId}".`, 401);
  }

  /** Checks a request to connect a CLI, before showing it to the person. */
  check(a: Authorization) {
    this.checkClient(a.clientId);
    if (!isLoopbackRedirect(a.redirectUri)) throw new OAuthError("invalid_request", "The redirect must go back to the CLI on 127.0.0.1.");
    if (a.codeChallengeMethod !== "S256") throw new OAuthError("invalid_request", "Only PKCE with S256 is accepted.");
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(a.codeChallenge)) throw new OAuthError("invalid_request", "The code challenge is not valid.");
  }

  /** The person approved: a code for the CLI, in the redirect back to it. */
  approve(a: Authorization, userId: number): string {
    this.check(a);
    this.forgetOld();
    const code = randomBytes(32).toString("base64url");
    this.db
      .query(
        `INSERT INTO oauth_grants (kind, hash, client_id, redirect_uri, code_challenge, machine, user_id, status, created_at, expires_at)
         VALUES ('code', ?, ?, ?, ?, ?, ?, 'approved', ?, ?)`,
      )
      .run(sha256(code), a.clientId, a.redirectUri, a.codeChallenge, clean(a.machine), userId, now(), new Date(Date.now() + CODE_SECONDS * 1000).toISOString());
    return withParams(a.redirectUri, { code, ...(a.state ? { state: a.state } : {}) });
  }

  /** The person said no: the redirect tells the CLI. */
  deny(a: Authorization): string {
    this.check(a);
    return withParams(a.redirectUri, { error: "access_denied", ...(a.state ? { state: a.state } : {}) });
  }

  /** Codes that expired a day ago are no use to anyone: they go, so asking for codes can't grow the database. */
  private forgetOld() {
    this.db.query("DELETE FROM oauth_grants WHERE expires_at < ?").run(new Date(Date.now() - 86_400_000).toISOString());
  }

  /** Swaps an authorization code, with the PKCE verifier, for a CLI session. */
  exchangeCode(p: { code: string; codeVerifier: string; redirectUri: string; clientId: string }): { tokens: TokenPair; sessionId: number } {
    this.checkClient(p.clientId);
    const g = this.db.query("SELECT * FROM oauth_grants WHERE hash = ? AND kind = 'code'").get(sha256(p.code)) as GrantRow | null;
    const bad = new OAuthError("invalid_grant", "The code is not valid: it expired, was already used, or doesn't match.");
    if (!g || g.status !== "approved" || g.expires_at < now() || g.client_id !== p.clientId || g.redirect_uri !== p.redirectUri) throw bad;
    if (!g.code_challenge || s256(p.codeVerifier) !== g.code_challenge) throw bad;
    if (this.db.query("UPDATE oauth_grants SET status = 'used' WHERE id = ? AND status = 'approved'").run(g.id).changes !== 1) throw bad;
    const { session, tokens } = this.sessions.openCli(g.user_id!, g.machine);
    return { tokens, sessionId: session.id };
  }

  // --- device flow ---

  startDevice(p: { clientId: string; machine?: string }): { deviceCode: string; userCode: string; expiresIn: number; interval: number } {
    this.checkClient(p.clientId);
    this.forgetOld();
    const deviceCode = randomBytes(32).toString("base64url");
    const raw = Array.from({ length: 8 }, () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)]).join("");
    this.db
      .query(
        `INSERT INTO oauth_grants (kind, hash, user_code_hash, client_id, machine, status, created_at, expires_at)
         VALUES ('device', ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(sha256(deviceCode), sha256(raw), p.clientId, clean(p.machine), now(), new Date(Date.now() + DEVICE_SECONDS * 1000).toISOString());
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
    this.checkClient(p.clientId);
    const g = this.db.query("SELECT * FROM oauth_grants WHERE hash = ? AND kind = 'device'").get(sha256(p.deviceCode)) as GrantRow | null;
    if (!g || g.client_id !== p.clientId) throw new OAuthError("invalid_grant", "Unknown device code.");
    if (g.expires_at < now()) throw new OAuthError("expired_token", "The code expired: start again.");
    const last = g.polled_at ? new Date(g.polled_at).getTime() : 0;
    this.db.query("UPDATE oauth_grants SET polled_at = ? WHERE id = ?").run(now(), g.id);
    if (g.status === "denied") throw new OAuthError("access_denied", "The connection was refused in the browser.");
    if (g.status === "used") throw new OAuthError("invalid_grant", "This code was already used.");
    if (g.status === "pending") {
      if (Date.now() - last < (DEVICE_INTERVAL - 1) * 1000) throw new OAuthError("slow_down", `Ask at most every ${DEVICE_INTERVAL} seconds.`);
      throw new OAuthError("authorization_pending", "Waiting for the person to approve it in the browser.");
    }
    if (this.db.query("UPDATE oauth_grants SET status = 'used' WHERE id = ? AND status = 'approved'").run(g.id).changes !== 1) {
      throw new OAuthError("invalid_grant", "This code was already used.");
    }
    const { session, tokens } = this.sessions.openCli(g.user_id!, g.machine);
    return { tokens, sessionId: session.id };
  }
}

function withParams(uri: string, params: Record<string, string>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}
