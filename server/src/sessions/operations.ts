// Sessions: the browser signs in (a password, or a one-time code from `fontego open`) and keeps a cookie; the CLI
// signs in through the browser with OAuth (oauth/). Both are sessions with a lifetime (policies.ts).

import { CLI_CLIENT_ID, RenameSessionBody, SessionBody, type ClosedSession, type CommandArg, type CommandOutput, type InstanceInfo, type MySessionsResponse, type OtherAccount, type SessionInfo } from "@fontego/core";
import { VERSION } from "../config.ts";
import type { Context } from "../context.ts";
import { ApiError, forbidden, notFound } from "../errors.ts";
import { json, reply } from "../http/respond.ts";
import { answer, operation, type LogAs } from "../http/operation.ts";
import { cookieToken, SESSION_COOKIE, type Principal } from "../identity.ts";
import { clientIp } from "../http/client-ip.ts";
import { browserLabel } from "./sessions.ts";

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

/**
 * A one-time code signs the browser in as its person; one of someone else's, while the browser is signed in as
 * another person, waits for that person to choose (409 other_account, with both): otherwise a link on another site,
 * with a code its author made for themselves, would swap the browser's session for theirs without a click (login
 * CSRF), and what the person did next would land in someone else's account. The code isn't spent.
 */
function refuseAnotherAccount(req: Request, ctx: Context, code: string) {
  const cookie = cookieToken(req);
  const current = cookie ? ctx.sessions.find(cookie, "cookie") : null;
  const owner = ctx.loginCodes.owner(code);
  if (!current || owner === null || owner === current.user_id) return;
  const [now, then] = [ctx.users.byId(current.user_id), ctx.users.byId(owner)];
  if (!now || !then || now.disabled) return;
  const details: OtherAccount = { signedIn: { email: now.email, name: now.name }, code: { email: then.email, name: then.name } };
  throw new ApiError(
    409,
    "other_account",
    `This link signs the browser in as ${then.email}, and it is signed in as ${now.email}.`,
    "Choose on the page which one to go on with.",
    details,
  );
}

export { clientIp } from "../http/client-ip.ts";
export const BROWSER_ONLY = "proving who you are stays in the browser";

/** Connecting a CLI or an app is a person's decision, made in a signed-in browser, not by whoever holds a token. */
export function requireBrowser(me: Principal) {
  if (me.credential.type !== "session" || me.credential.kind !== "web") {
    throw forbidden("Approve it from a signed-in browser.", "Open the link you were given (by the CLI, or by the app) in your browser.");
  }
}

/** One of your open sessions, by the id in a path; someone else's looks the same as one that doesn't exist. */
function ownOpenSession(ctx: Context, me: Principal, id: string) {
  const s = /^\d+$/.test(id) ? ctx.sessions.get(Number(id)) : null;
  if (!s || s.user_id !== me.user.id || !ctx.sessions.isActive(s)) {
    throw notFound(`No open session ${id} of yours.`, "`fontego account sessions` lists them.");
  }
  return s;
}

/** Open sessions as a table: yours, or, for a server admin, everyone's (with a PERSON column in front) */
export const sessionColumns: Extract<CommandOutput, { kind: "table" }>["columns"] = [
  { header: "ID", value: "{id}" },
  { header: "KIND", value: "{kind}" },
  { header: "BROWSER OR MACHINE", value: "{label}{current|if: (this one)}" },
  { header: "LAST USED", value: "{lastUsedAt|datetime}" },
  { header: "ENDS", value: "{expiresAt|date}" },
];

/** A session to pick, at a terminal, from a list of them (`from`: yours, or a server admin's list of everyone's) */
export const sessionArg = (from: string, label: string): CommandArg => ({
  name: "ID",
  to: "path.id",
  description: `From fontego ${from === "/me/sessions" ? "account" : "admin"} sessions`,
  choices: { from, rows: "sessions", value: "{id}", label },
});
const MY_SESSION = sessionArg("/me/sessions", "{kind} · {label}{current|if: (this one)}");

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
      // While nobody can sign in yet, the sign-in page says why and where the admin's link is
      const firstAdmin = ctx.users.firstAdmin();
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
        ...(firstAdmin ? { firstAdmin } : {}),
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
      if ("code" in body && !body.switchAccount) refuseAnotherAccount(req, ctx, body.code);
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
        args: [MY_SESSION],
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
          MY_SESSION,
          { name: "NAME", to: "body.label", description: "Up to 80 characters, in quotes if it has spaces" },
        ],
        output: { kind: "message", text: 'Session {id} is now "{label}".' },
      },
    },
    answers: answer<SessionInfo>(),
    handler: ({ ctx, me, params, body }) => ctx.sessions.info(ctx.sessions.rename(ownOpenSession(ctx, me, params.id).id, body.label), me.credential),
  }),
];
