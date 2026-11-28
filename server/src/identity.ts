// Who is calling. The rest of the server only sees a Principal and never knows where it came from.
// Adapters: "local" (tokens created by the admin, stored hashed in the gate's database). Planned: OIDC, external
// identity providers.

import type { Principal, Store } from "./db.ts";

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

  constructor(private readonly store: Store) {}

  async authenticate(request: Request): Promise<Principal | null> {
    const token = bearerToken(request) ?? cookieToken(request);
    if (!token) return null;
    return this.store.principalForToken(token);
  }
}
