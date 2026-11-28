// Sessions: the browser signs in (a password, a token, or a one-time code from `fontego open`) and keeps a cookie;
// the CLI signs in through the browser with OAuth (oauth.ts). Both are sessions with a lifetime (policies.ts).

import {
  AuthorizeBody,
  DeviceDecisionBody,
  DeviceStartBody,
  RenameSessionBody,
  RevokeBody,
  SessionBody,
  TokenBody,
  type ClosedSession,
  type CommandOutput,
  type DeviceAuthorization,
  type InstanceInfo,
  type MySessionsResponse,
  type SessionInfo,
  type TokenResponse,
} from "@fontego/core";
import { VERSION } from "../config.ts";
import type { Context } from "../context.ts";
import { ApiError, forbidden, notFound } from "../errors.ts";
import { json, readBody, reply } from "../http/respond.ts";
import { answer, operation, type LogAs, type ServerHandle } from "../http/operation.ts";
import { cookieToken, SESSION_COOKIE, type Principal } from "../identity.ts";
import { clientIp } from "../http/client-ip.ts";
import { CLI_CLIENT_ID, OAuthError } from "./oauth.ts";
import { ACCESS_TOKEN_SECONDS, browserLabel, type TokenPair } from "./sessions.ts";

function sessionCookie(req: Request, ctx: Context, value: string, maxAge: number): string {
  const https =
    new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https" || ctx.config.publicUrl.startsWith("https:");
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${https ? "; Secure" : ""}`;
}


/** Signs a browser in as that person: a web session, its secret in the cookie. */
export function openWebSession(req: Request, ctx: Context, userId: number, logAs: LogAs): Response {
  const { session, cookie } = ctx.sessions.openWeb(userId, browserLabel(req.headers.get("user-agent")));
  const u = ctx.users.byId(userId)!;
  logAs.userId = userId;
  logAs.by = { type: "session", id: session.id };
  const maxAge = Math.max(0, Math.floor((new Date(session.expires_at).getTime() - Date.now()) / 1000));
  return json({ user: { id: u.id, email: u.email, name: u.name, isAdmin: u.is_admin === 1 } }, 200, { "set-cookie": sessionCookie(req, ctx, cookie, maxAge) });
}

export { clientIp } from "../http/client-ip.ts";
export const BROWSER_ONLY = "proving who you are stays in the browser";

/** Connecting a CLI is a person's decision, made in a signed-in browser, not by whoever holds a token. */
function requireBrowser(me: Principal) {
  if (me.credential.type !== "session" || me.credential.kind !== "web") {
    throw forbidden("Approve it from a signed-in browser.", "Open the link the CLI showed in your browser.");
  }
}

const asApiError = (e: unknown) => (e instanceof OAuthError ? new ApiError(e.status, e.code, e.message) : e);

function tokenResponse(ctx: Context, sessionId: number, tokens: TokenPair): TokenResponse {
  const s = ctx.sessions.get(sessionId)!;
  return {
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_SECONDS,
    refresh_token: tokens.refreshToken,
    session: { id: s.id, expiresAt: ctx.sessions.endsAt(s).toISOString(), email: ctx.users.byId(s.user_id)!.email },
  };
}

/** One of your open sessions, by the id in a path; someone else's looks the same as one that doesn't exist. */
function ownOpenSession(ctx: Context, me: Principal, id: string) {
  const s = /^\d+$/.test(id) ? ctx.sessions.get(Number(id)) : null;
  if (!s || s.user_id !== me.user.id || !ctx.sessions.isActive(s)) {
    throw notFound(`No open session ${id} of yours.`, "`fontego account sessions` lists them.");
  }
  return s;
}

/** Errors of the token endpoint as OAuth says (RFC 6749 §5.2): {error, error_description}. */
const oauthError = (code: string, description: string, status = 400) =>
  json({ error: code, error_description: description }, status, { "cache-control": "no-store" });

/** Open sessions as a table: yours, or, for a server admin, everyone's (with a PERSON column in front) */
export const sessionColumns: Extract<CommandOutput, { kind: "table" }>["columns"] = [
  { header: "ID", value: "{id}" },
  { header: "KIND", value: "{kind}" },
  { header: "BROWSER OR MACHINE", value: "{label}{current|if: (this one)}" },
  { header: "LAST USED", value: "{lastUsedAt|datetime}" },
  { header: "ENDS", value: "{expiresAt|date}" },
];

export const sessionOperations = [
  operation({
    method: "GET",
    path: "/instance",
    summary: "What this server is, how long its sessions last, and where its CLI signs in (OAuth endpoints)",
    access: "public",
    log: false,
    cli: { builtins: ["login"] },
    mcp: { exempt: "signing in, which the CLI does for its machine" },
    handler: ({ ctx }): InstanceInfo => {
      const base = ctx.config.publicUrl.replace(/\/+$/, "");
      return {
        name: ctx.settings.displayName(),
        software: "fontego",
        version: VERSION,
        sessions: ctx.policies.current(),
        oauth: {
          authorizationEndpoint: `${base}/oauth/authorize`,
          tokenEndpoint: `${base}/v1/oauth/token`,
          deviceAuthorizationEndpoint: `${base}/v1/oauth/device`,
          verificationUri: `${base}/device`,
          revocationEndpoint: `${base}/v1/oauth/revoke`,
          clientId: CLI_CLIENT_ID,
        },
      };
    },
  }),

  operation({
    method: "POST",
    path: "/session",
    summary: "Sign a browser in, with email and password, or a one-time code from fontego open (never a token); the session goes in an HttpOnly cookie",
    access: "public",
    body: SessionBody,
    cli: { exempt: BROWSER_ONLY },
    handler: async ({ req, ctx, body, logAs, server }) => {
      // Never with a token: it reaches only some workspaces, and the browser would reach everything its person does.
      const userId =
        "email" in body ? await ctx.accounts.signIn(body.email, body.password, clientIp(req, server, ctx.config.clientIpHeader)) : ctx.loginCodes.use(body.code);
      if (!userId) {
        throw new ApiError(401, "unauthenticated", "That link is not valid: it works once, for two minutes.", "Run `fontego open` again.");
      }
      return openWebSession(req, ctx, userId, logAs);
    },
  }),

  operation({
    method: "DELETE",
    path: "/session",
    summary: "Sign the browser out: its session closes",
    access: "public",
    cli: { exempt: BROWSER_ONLY },
    handler: ({ req, ctx, logAs }) => {
      const cookie = cookieToken(req);
      const s = cookie ? ctx.sessions.bySecret(cookie) : null;
      if (s) {
        ctx.sessions.revoke(s.id, "signed out");
        logAs.userId = s.user_id;
        logAs.by = { type: "session", id: s.id };
      }
      return json({ ok: true }, 200, { "set-cookie": sessionCookie(req, ctx, "", 0) });
    },
  }),

  operation({
    method: "POST",
    path: "/session/code",
    summary: "A one-time link that opens the web app already signed in (valid two minutes)",
    access: "session",
    status: 201,
    cli: { builtins: ["open"] },
    mcp: { exempt: "opens the web app in a browser on the machine" },
    handler: ({ ctx, me }) => {
      const { code, expiresAt } = ctx.loginCodes.create(me.user.id);
      return { code, expiresAt, url: `${ctx.config.publicUrl.replace(/\/+$/, "")}/#/login?code=${code}` };
    },
  }),

  // --- your own sessions: where you are signed in ---

  operation({
    method: "GET",
    path: "/me/sessions",
    summary: "Where you are signed in: your open sessions (browsers and CLIs), newest first; `current` marks the one of this call",
    access: "session",
    cli: {
      command: {
        name: "account sessions",
        summary: "Where you are signed in: your open sessions, in browsers and CLIs",
        group: "Account",
        output: { kind: "table", rows: "sessions", columns: sessionColumns, empty: "(no open sessions)" },
      },
    },
    answers: answer<MySessionsResponse>(),
    handler: ({ ctx, me }) => ({ sessions: ctx.sessions.list({ userId: me.user.id }).map((s) => ctx.sessions.info(s, me.credential)) }),
  }),

  operation({
    method: "DELETE",
    path: "/me/sessions/{id}",
    summary: "Close one of your sessions at once; closing the one this call uses is signing out (a browser's cookie goes too)",
    access: "session",
    cli: {
      command: {
        name: "account sessions close",
        summary: "Close one of your sessions at once (sign that browser or CLI out)",
        group: "Account",
        args: [{ name: "ID", to: "path.id", description: "From fontego account sessions" }],
        output: { kind: "message", text: "Session {closed} closed.{current|if: It was the one in use here: sign in again with fontego login.}" },
      },
    },
    answers: answer<ClosedSession>(),
    handler: ({ ctx, me, req, params }) => {
      const s = ownOpenSession(ctx, me, params.id);
      const current = me.credential.type === "session" && me.credential.id === s.id;
      ctx.sessions.revoke(s.id, current ? "signed out" : "closed from another session of the same person");
      const out: ClosedSession = { closed: s.id, current };
      // A browser that closes its own session is signed out, as with DELETE /session: its cookie goes too.
      return current && me.credential.type === "session" && me.credential.kind === "web" ? reply(out, 200, { "set-cookie": sessionCookie(req, ctx, "", 0) }) : out;
    },
  }),

  operation({
    method: "PATCH",
    path: "/me/sessions/{id}",
    summary: "Give one of your sessions another name: the browser or machine Your account lists it as",
    access: "session",
    body: RenameSessionBody,
    cli: {
      command: {
        name: "account sessions rename",
        summary: "Give one of your sessions another name, to tell your browsers and machines apart",
        group: "Account",
        args: [
          { name: "ID", to: "path.id", description: "From fontego account sessions" },
          { name: "NAME", to: "body.label", description: "Up to 80 characters, in quotes if it has spaces" },
        ],
        output: { kind: "message", text: 'Session {id} is now "{label}".' },
      },
    },
    answers: answer<SessionInfo>(),
    handler: ({ ctx, me, params, body }) => ctx.sessions.info(ctx.sessions.rename(ownOpenSession(ctx, me, params.id).id, body.label), me.credential),
  }),

  // --- OAuth: the CLI signs in through the browser ---

  operation({
    method: "POST",
    path: "/oauth/authorize",
    summary: "From a signed-in browser: connect a CLI (or refuse); answers where to send the browser back",
    access: "session",
    body: AuthorizeBody,
    cli: { exempt: BROWSER_ONLY },
    handler: ({ ctx, me, body }) => {
      requireBrowser(me);
      const a = {
        clientId: body.client_id,
        redirectUri: body.redirect_uri,
        codeChallenge: body.code_challenge,
        codeChallengeMethod: body.code_challenge_method,
        state: body.state,
        machine: body.machine,
      };
      try {
        return { redirect: body.approve ? ctx.oauth.approve(a, me.user.id) : ctx.oauth.deny(a) };
      } catch (e) {
        throw asApiError(e);
      }
    },
  }),

  operation({
    method: "POST",
    path: "/oauth/device",
    summary: "A CLI without a browser asks to sign in: a short code for the person to type at /device (RFC 8628)",
    access: "public",
    body: DeviceStartBody,
    cli: { builtins: ["login"] },
    mcp: { exempt: "signing in, which the CLI does for its machine" },
    handler: ({ ctx, body }): DeviceAuthorization => {
      try {
        const d = ctx.oauth.startDevice({ clientId: body.client_id, machine: body.machine });
        const page = `${ctx.config.publicUrl.replace(/\/+$/, "")}/device`;
        return {
          device_code: d.deviceCode,
          user_code: d.userCode,
          verification_uri: page,
          verification_uri_complete: `${page}?code=${d.userCode}`,
          expires_in: d.expiresIn,
          interval: d.interval,
        };
      } catch (e) {
        throw asApiError(e);
      }
    },
  }),

  operation({
    method: "GET",
    path: "/oauth/device/{code}",
    summary: "From a signed-in browser: which machine a device code would connect",
    access: "session",
    cli: { exempt: BROWSER_ONLY },
    handler: ({ ctx, me, params }) => {
      requireBrowser(me);
      try {
        return ctx.oauth.deviceInfo(params.code);
      } catch (e) {
        throw asApiError(e);
      }
    },
  }),

  operation({
    method: "POST",
    path: "/oauth/device/{code}",
    summary: "From a signed-in browser: connect the machine of a device code, or refuse",
    access: "session",
    body: DeviceDecisionBody,
    cli: { exempt: BROWSER_ONLY },
    handler: ({ ctx, me, params, body }) => {
      requireBrowser(me);
      try {
        ctx.oauth.decideDevice(params.code, me.user.id, body.approve);
        return { ok: true };
      } catch (e) {
        throw asApiError(e);
      }
    },
  }),

  operation({
    method: "POST",
    path: "/oauth/token",
    summary: "OAuth token endpoint (form or JSON): an authorization code with PKCE, a device code or a refresh token, for an access token (one hour) and a new refresh token",
    access: "public",
    cli: { builtins: ["login"] },
    mcp: { exempt: "signing in, which the CLI does for its machine" },
    handler: async ({ req, ctx, logAs }) => {
      const parsed = TokenBody.safeParse(await readBody(req));
      if (!parsed.success) return oauthError("invalid_request", parsed.error.issues[0]?.message ?? "Malformed request.");
      const body = parsed.data;
      try {
        let issued: { tokens: TokenPair; sessionId: number };
        if (body.grant_type === "authorization_code") {
          issued = ctx.oauth.exchangeCode({ code: body.code, codeVerifier: body.code_verifier, redirectUri: body.redirect_uri, clientId: body.client_id });
        } else if (body.grant_type === "refresh_token") {
          const r = ctx.sessions.refresh(body.refresh_token);
          if (r === "reused") return oauthError("invalid_grant", "This refresh token was already used, so the session was closed: sign in again.");
          if (!r || ctx.users.byId(r.session.user_id)?.disabled) return oauthError("invalid_grant", "The session ended: sign in again.");
          issued = { tokens: r.tokens, sessionId: r.session.id };
        } else {
          issued = ctx.oauth.pollDevice({ deviceCode: body.device_code, clientId: body.client_id });
        }
        const out = tokenResponse(ctx, issued.sessionId, issued.tokens);
        logAs.userId = ctx.sessions.get(issued.sessionId)!.user_id;
        logAs.by = { type: "session", id: issued.sessionId };
        return json(out, 200, { "cache-control": "no-store" });
      } catch (e) {
        if (e instanceof OAuthError) return oauthError(e.code, e.message, e.status);
        throw e;
      }
    },
  }),

  operation({
    method: "POST",
    path: "/oauth/revoke",
    summary: "Close the session of an access or refresh token (RFC 7009); answers 200 even for unknown tokens",
    access: "public",
    cli: { builtins: ["logout"] },
    mcp: { exempt: "signing out, which the CLI does for its machine" },
    handler: async ({ req, ctx, logAs }) => {
      const parsed = RevokeBody.safeParse(await readBody(req));
      if (!parsed.success) return oauthError("invalid_request", "Send the token to revoke.");
      const s = ctx.sessions.bySecret(parsed.data.token);
      if (s) {
        ctx.sessions.revoke(s.id, "signed out from the CLI");
        logAs.userId = s.user_id;
        logAs.by = { type: "session", id: s.id };
      }
      return json({}, 200);
    },
  }),
];
