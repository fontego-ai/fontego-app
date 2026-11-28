// Browser sessions: the web app signs in with an email and password, a token, or a one-time code from `fontego open`,
// and keeps a token of its own in an HttpOnly cookie.

import { SessionBody } from "@fontego/core";
import { WEB_SESSION } from "../accounts/tokens.ts";
import type { Context } from "../context.ts";
import { ApiError } from "../errors.ts";
import { json } from "../http/respond.ts";
import { route, type ServerHandle } from "../http/route.ts";
import { cookieToken, SESSION_COOKIE } from "../identity.ts";

const SESSION_DAYS = 30;

function sessionCookie(req: Request, ctx: Context, value: string, maxAge: number): string {
  const https =
    new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https" || ctx.config.publicUrl.startsWith("https:");
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${https ? "; Secure" : ""}`;
}

/** Signs a browser in as that person: a session token of its own, in the cookie. */
export function openWebSession(req: Request, ctx: Context, userId: number, logAs: { userId?: number; tokenId?: number }): Response {
  const t = ctx.tokens.create(userId, WEB_SESSION, "person");
  const me = ctx.tokens.principal(t.token)!;
  logAs.userId = userId;
  logAs.tokenId = t.id;
  return json({ user: me.user }, 200, { "set-cookie": sessionCookie(req, ctx, t.token, SESSION_DAYS * 86400) });
}

export const clientIp = (req: Request, server?: ServerHandle): string | null => server?.requestIP?.(req)?.address ?? null;

export const BROWSER_ONLY = "proving who you are stays in the browser";

export const sessionRoutes = [
  route({
    method: "POST",
    path: "/session",
    summary: "Sign a browser in, with email and password, a token, or a one-time code; the session goes in an HttpOnly cookie",
    access: "public",
    body: SessionBody,
    cli: { exempt: BROWSER_ONLY },
    handler: async ({ req, ctx, body, logAs, server }) => {
      let userId: number | null;
      if ("email" in body) userId = await ctx.accounts.signIn(body.email, body.password, clientIp(req, server));
      else if ("code" in body) userId = ctx.loginCodes.use(body.code);
      else userId = ctx.tokens.principal(body.token)?.user.id ?? null;
      if (!userId) {
        throw new ApiError(401, "unauthenticated", "That token or link is not valid (links work once, for two minutes).", "Run `fontego open` again, or paste a token.");
      }
      return openWebSession(req, ctx, userId, logAs);
    },
  }),

  route({
    method: "DELETE",
    path: "/session",
    summary: "Sign the browser out",
    access: "public",
    cli: { exempt: BROWSER_ONLY },
    handler: ({ req, ctx, logAs }) => {
      const current = cookieToken(req);
      const p = current ? ctx.tokens.principal(current) : null;
      if (p) {
        ctx.tokens.revoke(p.token.id);
        logAs.userId = p.user.id;
        logAs.tokenId = p.token.id;
      }
      return json({ ok: true }, 200, { "set-cookie": sessionCookie(req, ctx, "", 0) });
    },
  }),

  route({
    method: "POST",
    path: "/session/code",
    summary: "A one-time link that opens the web app already signed in (valid two minutes)",
    access: "user",
    status: 201,
    cli: { builtins: ["open"] },
    handler: ({ ctx, me }) => {
      const { code, expiresAt } = ctx.loginCodes.create(me.user.id);
      return { code, expiresAt, url: `${ctx.config.publicUrl.replace(/\/+$/, "")}/#/login?code=${code}` };
    },
  }),
];
