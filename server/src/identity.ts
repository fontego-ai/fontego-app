// Who is calling. The rest of the server only sees a Principal and never knows where it came from.
// Adapters: "local" (tokens created on this server, stored hashed). Planned: OIDC and other identity providers.

import type { Tokens } from "./accounts/tokens.ts";

export interface Principal {
  user: { id: number; email: string; name: string; isAdmin: boolean };
  token: { id: number; label: string; kind: "person" | "agent" };
}

export interface IdentityProvider {
  readonly kind: string;
  authenticate(request: Request): Promise<Principal | null>;
}

export function bearerToken(request: Request): string | null {
  const h = request.headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m?.[1] ?? null;
}

export const SESSION_COOKIE = "fontego_session";

/** The browser session: a token of its own, kept in an HttpOnly cookie that scripts can't read. */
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

  constructor(private readonly tokens: Tokens) {}

  async authenticate(request: Request): Promise<Principal | null> {
    const token = bearerToken(request) ?? cookieToken(request);
    if (!token) return null;
    return this.tokens.principal(token);
  }
}
