// Browser sessions: the web app signs in with a token or a one-time code and keeps its own token in an HttpOnly
// cookie.

import { SessionBody } from "@fontego/core";
import type { Context } from "../context.ts";
import { ApiError } from "../errors.ts";
import { json } from "../http/respond.ts";
import { route } from "../http/route.ts";
import { cookieToken, SESSION_COOKIE } from "../identity.ts";

const SESSION_DAYS = 30;

function sessionCookie(req: Request, ctx: Context, value: string, maxAge: number): string {
  const https =
    new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https" || ctx.config.publicUrl.startsWith("https:");
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${https ? "; Secure" : ""}`;
}

const BROWSER_ONLY = "the browser's own sign-in: proving who you are stays in the browser";

export const sessionRoutes = [
  route({
    method: "POST",
    path: "/session",
    summary: "Open a browser session with a token or a one-time code; the session goes in an HttpOnly cookie",
    access: "public",
    body: SessionBody,
    cli: { exempt: BROWSER_ONLY },
    handler: ({ req, ctx, body, logAs }) => {
      const userId = "code" in body ? ctx.loginCodes.use(body.code) : (ctx.tokens.principal(body.token)?.user.id ?? null);
      if (!userId) {
        throw new ApiError(401, "unauthenticated", "That token or link is not valid (links work once, for two minutes).", "Run `fontego open` again, or paste a token.");
      }
      const t = ctx.tokens.create(userId, "web session", "person");
      const me = ctx.tokens.principal(t.token)!;
      logAs.userId = userId;
      logAs.tokenId = t.id;
      return json({ user: me.user }, 200, { "set-cookie": sessionCookie(req, ctx, t.token, SESSION_DAYS * 86400) });
    },
  }),

  route({
    method: "DELETE",
    path: "/session",
    summary: "Close the browser session",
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
