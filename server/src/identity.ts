// Who is calling. The rest of the server only sees a Principal and never knows where it came from.
// Adapters: "local" (sessions, tokens and connected apps of this server, stored hashed). Planned: OIDC and other
// identity providers.

import type { Credential } from "@fontego/core";
import type { Tokens } from "./accounts/tokens.ts";
import { ApiError } from "./errors.ts";
import type { Apps } from "./oauth/apps.ts";
import { MCP_PATH } from "./mcp/resource.ts";
import { secretKind, type Sessions } from "./sessions/sessions.ts";
import type { Scope } from "./workspaces/workspaces.ts";

export interface Principal {
  /**
   * The person. `isAdmin` says whether this call acts as a server admin: a server admin's session does, a token or a
   * connected app never does, so everything that asks treats them as someone who isn't one.
   */
  user: { id: number; email: string; name: string; isAdmin: boolean };
  /** A session (a signed-in browser or CLI), a token, or an app its person connected */
  credential: Credential;
  /**
   * What a token or a connected app is limited to (workspaces.ts: reach); null for a session, which reaches what its
   * person does. A credential with a scope works only inside workspaces: never the account, never the server.
   */
  scope: Scope | null;
}

export interface IdentityProvider {
  readonly kind: string;
  /** Who sent a request; null when nobody (or nothing that works). May throw an ApiError that says more (a token that ended). */
  authenticate(request: Request): Promise<Principal | null>;
  /**
   * Whether what someone signed in with still works: the session open, the token not revoked, the person not
   * disabled. Answers that stay open (the event streams) ask again while they last.
   */
  isOpen(principal: Principal): boolean;
}

/** What a credential with a scope is, for the messages that say why it can't: a token, a connected app, or none (a session). */
export const scopedAs = (me: Principal): "token" | "app" | undefined => (me.scope ? (me.credential.type === "app" ? "app" : "token") : undefined);

export function bearerToken(request: Request): string | null {
  const h = request.headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m?.[1] ?? null;
}

export const SESSION_COOKIE = "fontego_session";

/** The browser session: a secret of its own, kept in an HttpOnly cookie that scripts can't read. */
export function cookieToken(request: Request): string | null {
  const h = request.headers.get("cookie");
  if (!h) return null;
  for (const part of h.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return v.join("=") || null;
  }
  return null;
}

export class LocalIdentity implements IdentityProvider {
  readonly kind = "local";

  constructor(
    private readonly tokens: Tokens,
    private readonly sessions: Sessions,
    private readonly apps: Apps,
    private readonly userById: (id: number) => { id: number; email: string; name: string; is_admin: number; disabled: number } | null,
    /** The MCP endpoint as this server has it now: the only resource an app's tokens are for */
    private readonly mcpResource: () => string,
  ) {}

  async authenticate(request: Request): Promise<Principal | null> {
    const bearer = bearerToken(request);
    // The MCP endpoint is for clients, which send their token: the web app's cookie counts for nothing there, so no
    // other site's page can make a browser call it
    const value = bearer ?? (new URL(request.url).pathname === MCP_PATH ? null : cookieToken(request));
    if (!value) return null;
    // A connected app's access token: only for the MCP endpoint it was given for (its audience, RFC 8707)
    const app = bearer ? this.apps.secretKind(bearer) : null;
    if (app) {
      const onMcp = new URL(request.url).pathname === MCP_PATH;
      // Elsewhere it reaches nothing, so it isn't noted as used
      const principal = app === "access" ? this.apps.principal(bearer!, this.mcpResource(), { touch: onMcp }) : null;
      if (principal && !onMcp) {
        throw new ApiError(
          401,
          "mcp_only",
          `This access was given to an app for ${this.mcpResource()}, and works only there.`,
          "For the API, sign in with fontego login (or make a token for a script: fontego account tokens create).",
        );
      }
      return principal;
    }
    const kind = secretKind(value);
    // A CLI's access token, or a browser's cookie: a session. Anything else in the header: a token.
    if (kind === "access" || (kind === "cookie" && !bearer)) {
      const s = this.sessions.find(value, kind);
      const u = s ? this.userById(s.user_id) : null;
      if (!s || !u || u.disabled) return null;
      return {
        user: { id: u.id, email: u.email, name: u.name, isAdmin: u.is_admin === 1 },
        credential: { type: "session", id: s.id, kind: s.kind, label: s.label, expiresAt: this.sessions.endsAt(s).toISOString() },
        scope: null,
      };
    }
    return bearer ? this.tokens.principal(bearer) : null;
  }

  isOpen(principal: Principal): boolean {
    const u = this.userById(principal.user.id);
    if (!u || u.disabled) return false;
    const c = principal.credential;
    if (c.type === "token") return this.tokens.isActive(c.id);
    if (c.type === "app") return this.apps.isActive(this.apps.get(c.id));
    const s = this.sessions.get(c.id);
    return !!s && this.sessions.isActive(s);
  }
}
