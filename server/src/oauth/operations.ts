// The authorization server's endpoints (one for every client: the CLI and apps), and your connected apps.
//
// - /oauth/authorize: the web app's page shows the request (GET) and sends the person's answer (POST), only from a
//   signed-in browser: proving who you are, and giving access, stays in the browser;
// - /oauth/token, /oauth/revoke and /oauth/device: for the clients themselves, in OAuth's own words and errors;
// - /me/apps: the apps you connected, to see and disconnect (everyone's, for a server admin, are in admin/).

import {
  AppGrantBody,
  AuthorizeBody,
  AuthorizeQuery,
  DeviceDecisionBody,
  DeviceStartBody,
  RevokeBody,
  TOKEN_DEFAULT_DAYS,
  TOKEN_MAX_DAYS,
  TokenBody,
  type AppsResponse,
  type AppTokenResponse,
  type AuthorizationRequest,
  type CommandArg,
  type CommandOutput,
  type DeviceAuthorization,
  type DisconnectedApp,
  type TokenResponse,
} from "@fontego/core";
import type { Context } from "../context.ts";
import { ApiError, badRequest } from "../errors.ts";
import { answer, operation, type LogAs } from "../http/operation.ts";
import { json, readBody, readText } from "../http/respond.ts";
import type { Principal } from "../identity.ts";
import { BROWSER_ONLY, requireBrowser } from "../sessions/operations.ts";
import { ACCESS_TOKEN_SECONDS, type TokenPair } from "../sessions/sessions.ts";
import type { AppRow, AppTokens } from "./apps.ts";
import { ClientError, isLoopback } from "./clients.ts";
import { OAuthError, type CheckedRequest } from "./codes.ts";
import { isMcpResource, OFFLINE_ACCESS, SCOPES } from "./metadata.ts";
import { mcpResource } from "../mcp/resource.ts";
import { checkRequest, RedirectError, type RequestFields } from "./requests.ts";

const GROUP = "Account";

/** Errors of the token and revocation endpoints as OAuth says (RFC 6749 §5.2): {error, error_description}. */
const oauthError = (code: string, description: string, status = 400) => json({ error: code, error_description: description }, status, { "cache-control": "no-store" });

/**
 * The token endpoint's request: a form (or JSON). A form's parameter may come only once (RFC 6749 §3.1), so a request
 * that names two resources, or two codes, is never judged by one of them.
 */
async function tokenRequest(req: Request): Promise<{ body: unknown } | { repeated: string }> {
  if (!(req.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) return { body: await readBody(req) };
  const params = new URLSearchParams(await readText(req));
  const keys = [...params.keys()];
  const repeated = keys.find((k, i) => keys.indexOf(k) !== i);
  return repeated !== undefined ? { repeated } : { body: Object.fromEntries(params) };
}

/** Why a refresh's scope can't be, or null: only this server's words (offline_access changes nothing) */
function scopeProblem(scope: string | undefined): string | null {
  const unknown = (scope ?? "").split(" ").filter(Boolean).find((w) => w !== OFFLINE_ACCESS && !(SCOPES as readonly string[]).includes(w));
  return unknown ? `Unknown scope "${unknown.slice(0, 100)}": this server gives ${SCOPES.join(" or ")}.` : null;
}

/** An OAuth error raised while the person is on the page, as the API's error the page shows */
const asApiError = (e: unknown) => (e instanceof OAuthError ? new ApiError(e.status, e.code, e.message) : e);

/**
 * Checks a request for the page. A client that can't connect, or an address back that isn't its own, is said here
 * only (400 invalid_client); anything else is also told to the client at its address (`details.redirect`), which the
 * page offers to go back to.
 */
async function checked(ctx: Context, fields: RequestFields, me: Principal): Promise<CheckedRequest> {
  try {
    return await checkRequest(ctx.clients, ctx.config, fields, me.user.id);
  } catch (e) {
    if (e instanceof ClientError) {
      throw new ApiError(400, "invalid_client", e.message, "Nothing was sent back to it. If you were connecting an app, tell whoever makes it.");
    }
    if (e instanceof RedirectError) throw new ApiError(400, e.code, e.message, "The app will hear it back where it asked.", { redirect: e.redirect });
    throw e;
  }
}

/** The CLI's answer at the token endpoint: its tokens, and when its session ends */
function cliTokens(ctx: Context, sessionId: number, tokens: TokenPair, logAs: LogAs): Response {
  const s = ctx.sessions.get(sessionId)!;
  logAs.userId = s.user_id;
  logAs.by = { type: "session", id: s.id };
  const out: TokenResponse = {
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_SECONDS,
    refresh_token: tokens.refreshToken,
    session: { id: s.id, expiresAt: ctx.sessions.endsAt(s).toISOString(), email: ctx.users.byId(s.user_id)!.email },
  };
  return json(out, 200, { "cache-control": "no-store" });
}

/** An app's answer at the token endpoint: its access token for the MCP endpoint, a new refresh token, its scope */
function appTokens(app: AppRow, tokens: AppTokens, logAs: LogAs): Response {
  logAs.userId = app.user_id;
  logAs.by = { type: "app", id: app.id };
  const out: AppTokenResponse = {
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: tokens.expiresIn,
    ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
    scope: tokens.scope,
  };
  return json(out, 200, { "cache-control": "no-store" });
}

/** Your connected apps as a table; a server admin's list has whose each is in front */
export const appColumns: Extract<CommandOutput, { kind: "table" }>["columns"] = [
  { header: "ID", value: "{id}" },
  { header: "APP", value: "{name}" },
  { header: "FROM", value: "{host}" },
  { header: "WORKSPACES", value: "{scope.workspaces|join}" },
  { header: "ACCESS", value: "{scope.access}" },
  { header: "ENDS", value: "{expiresAt|date} ({expiresAt|relative})" },
  { header: "LAST USED", value: "{lastUsedAt|datetime|dash}" },
];

/** A connected app to pick, at a terminal, from a list of them (`from`: yours, or a server admin's list of everyone's) */
export const appArg = (from: string, label: string): CommandArg => ({
  name: "ID",
  to: "path.id",
  description: `From fontego ${from === "/me/apps" ? "account" : "admin"} apps`,
  choices: { from, rows: "apps", value: "{id}", label },
});

export const oauthOperations = [
  // --- the page where the person decides ---

  operation({
    method: "GET",
    path: "/oauth/authorize",
    summary: "From a signed-in browser: what an app asking to connect is, where it goes back, what it asks for, and the workspaces you can give it",
    access: "session",
    query: AuthorizeQuery,
    cli: { exempt: BROWSER_ONLY },
    answers: answer<AuthorizationRequest>(),
    handler: async ({ ctx, me, query }) => {
      requireBrowser(me);
      const r = await checked(ctx, query, me);
      if (r.client.kind === "cli") throw badRequest("invalid_request", "This is the CLI asking: its page needs nothing more.");
      const back = new URL(r.redirectUri);
      const loopback = isLoopback(r.redirectUri);
      return {
        client: { id: r.client.id, name: r.client.name, host: r.client.host },
        redirect: { uri: r.redirectUri, host: back.host, loopback, sameHost: !loopback && back.host === r.client.host },
        asks: r.asks,
        workspaces: ctx.workspaces.visibleTo({ user: { id: me.user.id, isAdmin: false }, scope: null }).map((w) => ({ slug: w.slug, name: w.name })),
        days: { default: TOKEN_DEFAULT_DAYS, max: TOKEN_MAX_DAYS },
      };
    },
  }),

  operation({
    method: "POST",
    path: "/oauth/authorize",
    summary: "From a signed-in browser: connect a CLI or an app (with what you give it), or refuse; answers where to send the browser back",
    access: "session",
    body: AuthorizeBody,
    cli: { exempt: BROWSER_ONLY },
    handler: async ({ ctx, me, body }) => {
      requireBrowser(me);
      const r = await checked(ctx, body, me);
      if (!body.approve) return { redirect: ctx.codes.deny(r) };
      if (r.client.kind === "cli") return { redirect: ctx.codes.approveCli(r, me.user.id, body.machine) };
      const grant = AppGrantBody.safeParse({ workspaces: body.workspaces, all: body.all, access: body.access, expiresInDays: body.expiresInDays });
      // (AuthorizeBody leaves these loose, so that only an approval of an app checks them, here)
      if (!grant.success) {
        const issue = grant.error.issues[0]!;
        throw badRequest("invalid_body", `${issue.path.join(".") || "body"}: ${issue.message}.`, "Choose what it reaches and for how long, and allow it again.");
      }
      const g = grant.data;
      if (g.access === "write" && r.asks === "read") {
        throw badRequest("invalid_body", `${r.client.name} asked only to read: it can't be given more than it asks.`, "Allow it to read only.");
      }
      const workspaceIds = g.all ? null : ctx.workspaces.givableIds(me.user.id, g.workspaces ?? []);
      ctx.apps.checkRoom(me.user.id);
      const app = { ...r, client: r.client };
      return { redirect: ctx.codes.approveApp(app, me.user.id, { workspaceIds, access: g.access ?? "read", days: g.expiresInDays ?? TOKEN_DEFAULT_DAYS }) };
    },
  }),

  // --- the CLI without a browser: the device flow ---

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
        const d = ctx.codes.startDevice({ clientId: body.client_id, machine: body.machine });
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
        return ctx.codes.deviceInfo(params.code);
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
        ctx.codes.decideDevice(params.code, me.user.id, body.approve);
        return { ok: true };
      } catch (e) {
        throw asApiError(e);
      }
    },
  }),

  // --- the clients themselves ---

  operation({
    method: "POST",
    path: "/oauth/token",
    summary:
      "OAuth token endpoint (form or JSON): an authorization code with PKCE, a refresh token or (the CLI) a device code. The CLI gets its session's tokens; an app, an access token for this server's MCP endpoint (an hour) and a new refresh token",
    access: "public",
    cli: { builtins: ["login"] },
    mcp: { exempt: "signing in, which the CLI does for its machine" },
    handler: async ({ req, ctx, logAs }) => {
      const raw = await tokenRequest(req);
      if ("repeated" in raw) return oauthError("invalid_request", `"${raw.repeated}" comes more than once; each parameter goes once (RFC 6749 §3.1).`);
      const parsed = TokenBody.safeParse(raw.body);
      if (!parsed.success) return oauthError("invalid_request", parsed.error.issues[0]?.message ?? "Malformed request.");
      const body = parsed.data;
      try {
        if (body.grant_type === "authorization_code") {
          const out = ctx.codes.exchangeCode({ code: body.code, codeVerifier: body.code_verifier, redirectUri: body.redirect_uri, clientId: body.client_id, resource: body.resource });
          return out.kind === "cli" ? cliTokens(ctx, out.sessionId, out.tokens, logAs) : appTokens(out.app, out.tokens, logAs);
        }
        if (body.grant_type === "refresh_token") {
          if (ctx.apps.secretKind(body.refresh_token) === "refresh") {
            // A public client says who it is on every request (OAuth 2.1 §4.3.1): an app's refresh is its own only
            if (body.client_id === undefined) return oauthError("invalid_request", "Send the client_id the app's tokens were given to.");
            if (body.resource !== undefined && !isMcpResource(ctx.config, body.resource)) {
              return oauthError("invalid_target", `This server gives access only to its MCP endpoint, ${mcpResource(ctx.config)}.`);
            }
            const asked = scopeProblem(body.scope);
            if (asked) return oauthError("invalid_scope", asked);
            // The scope, when it is said, is what the app was given: its person chose it, and it isn't changed on the way
            const words = (body.scope ?? "").split(" ").filter((w) => w && w !== OFFLINE_ACCESS);
            const r = ctx.apps.refresh(body.refresh_token, body.client_id, words.length ? (words.includes("write") ? "write" : "read") : null);
            if (r === "reused") return oauthError("invalid_grant", "This refresh token was already used, so the app was disconnected: connect it again.");
            if (r === "scope") return oauthError("invalid_scope", "An app renews with the scope its person gave it; for another, connect it again.");
            if (!r || ctx.users.byId(r.app.user_id)?.disabled) return oauthError("invalid_grant", "The app's access ended: connect it again.");
            return appTokens(r.app, r.tokens, logAs);
          }
          const r = ctx.sessions.refresh(body.refresh_token);
          if (r === "reused") return oauthError("invalid_grant", "This refresh token was already used, so the session was closed: sign in again.");
          if (!r || ctx.users.byId(r.session.user_id)?.disabled) return oauthError("invalid_grant", "The session ended: sign in again.");
          return cliTokens(ctx, r.session.id, r.tokens, logAs);
        }
        const d = ctx.codes.pollDevice({ deviceCode: body.device_code, clientId: body.client_id });
        return cliTokens(ctx, d.sessionId, d.tokens, logAs);
      } catch (e) {
        if (e instanceof OAuthError) return oauthError(e.code, e.message, e.status);
        throw e;
      }
    },
  }),

  operation({
    method: "POST",
    path: "/oauth/revoke",
    summary: "Close the session or disconnect the app of an access or refresh token (RFC 7009); answers 200 even for unknown tokens",
    access: "public",
    cli: { builtins: ["logout"] },
    mcp: { exempt: "signing out, which the CLI does for its machine" },
    handler: async ({ req, ctx, logAs }) => {
      const parsed = RevokeBody.safeParse(await readBody(req));
      if (!parsed.success) return oauthError("invalid_request", "Send the token to revoke.");
      if (ctx.apps.secretKind(parsed.data.token)) {
        // An app says who it is (RFC 7009 §2.1, a public client): only its own secret, still usable, closes it
        if (!parsed.data.client_id) return oauthError("invalid_request", "Send the client_id the app's tokens were given to.");
        const app = ctx.apps.revocableBy(parsed.data.token, parsed.data.client_id);
        if (app) {
          ctx.apps.revoke(app.id, "revoked by the app");
          logAs.userId = app.user_id;
          logAs.by = { type: "app", id: app.id };
        }
        return json({}, 200);
      }
      const s = ctx.sessions.bySecret(parsed.data.token);
      if (s) {
        ctx.sessions.revoke(s.id, "signed out from the CLI");
        logAs.userId = s.user_id;
        logAs.by = { type: "session", id: s.id };
      }
      return json({}, 200);
    },
  }),

  // --- your connected apps ---

  operation({
    method: "GET",
    path: "/me/apps",
    summary: "The apps you connected through OAuth (MCP clients such as claude.ai) that still work: what each reaches, when it ends and when it was last used",
    access: "session",
    cli: {
      command: {
        name: "account apps",
        summary: "The apps you connected (claude.ai, Claude Desktop...): what each reaches and when it ends",
        group: GROUP,
        output: { kind: "table", rows: "apps", columns: appColumns, empty: "(no connected apps)" },
      },
    },
    answers: answer<AppsResponse>(),
    handler: ({ ctx, me }) => ({ apps: ctx.apps.list(me.user.id).map(({ user: _, ...a }) => a) }),
  }),

  operation({
    method: "DELETE",
    path: "/me/apps/{id}",
    summary: "Disconnect one of your apps: its tokens stop working at once",
    access: "session",
    cli: {
      command: {
        name: "account apps disconnect",
        summary: "Disconnect one of your apps: it can't reach anything from then on",
        group: GROUP,
        args: [appArg("/me/apps", "{name} from {host}")],
        output: { kind: "message", text: "App {disconnected} disconnected: it can't reach anything now." },
      },
    },
    answers: answer<DisconnectedApp>(),
    handler: ({ ctx, me, params, logAs }) => {
      const id = ctx.apps.disconnect(params.id, "disconnected by its person", me.user.id);
      logAs.target = `app ${id}`;
      return { disconnected: id };
    },
  }),
];
