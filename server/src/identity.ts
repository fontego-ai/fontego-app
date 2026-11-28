// Who is calling. The rest of the server only sees a Principal and never knows where it came from.
// Adapters: "local" (sessions and tokens of this server, stored hashed). Planned: OIDC and other identity providers.

import type { Credential } from "@fontego/core";
import type { Tokens } from "./accounts/tokens.ts";
import { secretKind, type Sessions } from "./sessions/sessions.ts";
import type { Scope } from "./workspaces/workspaces.ts";

export interface Principal {
  /**
   * The person. `isAdmin` says whether this call acts as a server admin: a server admin's session does, a token never
   * does, so everything that asks treats a token as someone who isn't one.
   */
  user: { id: number; email: string; name: string; isAdmin: boolean };
  /** A session (a signed-in browser or CLI) or a token */
  credential: Credential;
  /** What a token is limited to (workspaces.ts: reach); null for a session, which reaches what its person does */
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
    private readonly userById: (id: number) => { id: number; email: string; name: string; is_admin: number; disabled: number } | null,
  ) {}

  async authenticate(request: Request): Promise<Principal | null> {
    const bearer = bearerToken(request);
    const value = bearer ?? cookieToken(request);
    if (!value) return null;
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
    const s = this.sessions.get(c.id);
    return !!s && this.sessions.isActive(s);
  }
}
