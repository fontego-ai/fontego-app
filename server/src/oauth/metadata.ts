// This instance as an OAuth authorization server (RFC 8414): who issues (its public origin), what the tokens it gives
// apps are for (its MCP endpoint, RFC 8707), the scopes, and the metadata clients read before they ask anyone to sign
// in. One server for every client: the CLI signs in here too, through the same endpoints.

import type { Config } from "../config.ts";
import { MCP_PATH, type AuthorizationServer } from "../mcp/resource.ts";

/**
 * What an app may be given, in OAuth's words: reading, or also writing (which includes reading). Which workspaces is
 * the person's choice on the consent page, as for a token. `offline_access` is accepted and changes nothing: an app
 * gets refresh tokens when its metadata names that grant.
 */
export const SCOPES = ["read", "write"] as const;
export const OFFLINE_ACCESS = "offline_access";

const DOCS = "https://docs.fontego.ai";

/** The device flow's grant type (RFC 8628), which only the CLI uses */
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** The issuer: this instance's public origin, as clients reach it (lowercase, no path, no trailing slash). */
export const issuerOf = (config: Config): string => new URL(config.publicUrl).origin;

/**
 * Whether a `resource` names this instance's MCP endpoint (mcpResource, in mcp/resource.ts: what every app's tokens
 * are for). The scheme and host may come in any case and the default port may be said (URL takes them away), and a
 * trailing slash is the same resource; anything else is another one.
 */
export function isMcpResource(config: Config, resource: string): boolean {
  let u: URL;
  try {
    u = new URL(resource);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  return u.origin === issuerOf(config) && u.pathname.replace(/\/$/, "") === MCP_PATH;
}

/** What the MCP endpoint tells clients about this server (Context.authorization), for its protected resource metadata and its 401. */
export const authorizationOf = (config: Config): AuthorizationServer => ({ issuer: issuerOf(config), scopesSupported: [...SCOPES], challengeScope: SCOPES.join(" ") });

/** The authorization server's metadata (RFC 8414, with RFC 9207 and the client ID metadata documents of MCP). */
export function authorizationServerMetadata(config: Config) {
  const issuer = issuerOf(config);
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/v1/oauth/token`,
    revocation_endpoint: `${issuer}/v1/oauth/revoke`,
    device_authorization_endpoint: `${issuer}/v1/oauth/device`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token", DEVICE_GRANT],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...SCOPES],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${DOCS}/guides/connected-apps`,
  };
}

export const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";

/**
 * Serves the metadata at its well-known address, to anyone and from any origin (a client in a browser reads it too);
 * null for every other path, so the server goes on to the next handler.
 */
export function oauthWellKnown(config: Config): (req: Request) => Response | null {
  return (req) => {
    if (new URL(req.url).pathname !== AUTHORIZATION_SERVER_PATH) return null;
    const headers = {
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex, nofollow",
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...headers, "access-control-allow-methods": "GET", "access-control-max-age": "86400" } });
    if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { ...headers, allow: "GET, HEAD, OPTIONS" } });
    return Response.json(authorizationServerMetadata(config), { headers: { ...headers, "cache-control": "public, max-age=300" } });
  };
}
