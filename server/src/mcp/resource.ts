// The MCP endpoint as an OAuth protected resource (RFC 9728): its canonical address, the metadata that says which
// authorization server issues access to it, and what a 401 says. The authorization server itself is another part of
// the server (it fills Context.authorization); without one, nothing here names one.

import type { Config } from "../config.ts";

/** Where the MCP lives on this server, outside /v1: its own protocol, with its own versions. */
export const MCP_PATH = "/mcp";
export const PROTECTED_RESOURCE_PATHS = ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"];

/**
 * The authorization server that issues access to the MCP, when the instance has one: its issuer, the scopes it
 * grants, and the ones a client should ask for when told to sign in.
 */
export interface AuthorizationServer {
  issuer: string;
  scopesSupported: string[];
  challengeScope?: string;
}

/**
 * The MCP's canonical address, as a client writes it and as the tokens issued for it name it (RFC 8707): the origin of
 * the public URL, in lowercase as URL gives it, then /mcp, never with a slash at the end.
 */
export const mcpResource = (config: Pick<Config, "publicUrl">) => `${new URL(config.publicUrl).origin}${MCP_PATH}`;

/** The metadata's address, with the resource's path after the well-known prefix (RFC 9728, section 3.1). */
export const protectedResourceUrl = (config: Pick<Config, "publicUrl">) => `${new URL(config.publicUrl).origin}${PROTECTED_RESOURCE_PATHS[0]}`;

/** RFC 9728's document: the same at both addresses. */
export function protectedResourceMetadata(config: Pick<Config, "publicUrl">, as: AuthorizationServer, name: string) {
  return {
    resource: mcpResource(config),
    authorization_servers: [as.issuer],
    scopes_supported: as.scopesSupported,
    bearer_methods_supported: ["header"],
    resource_name: name,
    resource_documentation: "https://docs.fontego.ai/guides/mcp/",
  };
}

/** The quoted value of an auth-param (RFC 9110): a backslash before a quote or a backslash. */
const quoted = (v: string) => `"${v.replace(/["\\]/g, (c) => `\\${c}`)}"`;

/**
 * The WWW-Authenticate of a 401 from the MCP: where its metadata is and what to ask for, when there is an
 * authorization server; and `invalid_token` when a credential came and doesn't work (RFC 6750, section 3).
 */
export function challenge(config: Pick<Config, "publicUrl">, as: AuthorizationServer | null, sent: boolean): string {
  const params: string[] = [];
  if (sent) params.push(`error=${quoted("invalid_token")}`);
  if (as) {
    params.push(`resource_metadata=${quoted(protectedResourceUrl(config))}`);
    const scope = as.challengeScope ?? as.scopesSupported.join(" ");
    if (scope) params.push(`scope=${quoted(scope)}`);
  }
  return params.length ? `Bearer ${params.join(", ")}` : "Bearer";
}
