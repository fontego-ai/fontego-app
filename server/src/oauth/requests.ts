// An authorization request, as a client sends the browser to /oauth/authorize, checked before the person sees it and
// again when they answer. In this order, because what may be told to the client depends on it (RFC 6749 §4.1.2.1):
//
// 1. who the client is (clients.ts) and whether the address to go back to is one of its own: if not, the page says
//    so and nothing goes back, since the address may be anyone's;
// 2. everything else (the response type, PKCE, the scope, the resource): wrong, and the client hears it back at its
//    address, with its state and who issued the answer.

import type { Config } from "../config.ts";
import { answerUrl, type CheckedRequest } from "./codes.ts";
import { ClientError, isCliRedirect, redirectAllowed, type ClientDirectory } from "./clients.ts";
import { isMcpResource, issuerOf, OFFLINE_ACCESS, SCOPES } from "./metadata.ts";
import { mcpResource } from "../mcp/resource.ts";

/** What can go wrong once the address back is trusted: the client hears it there (`redirect`), and the page says it. */
export class RedirectError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly redirect: string,
  ) {
    super(message);
  }
}

/** The fields of a request, as the browser brought them (AuthorizeQuery or AuthorizeBody in core). */
export interface RequestFields {
  client_id: string;
  redirect_uri: string;
  response_type?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  state?: string;
  scope?: string;
  resource?: string;
}

/** Checks a request for the person `asker`, who is looking at it in a signed-in browser. */
export async function checkRequest(clients: ClientDirectory, config: Config, q: RequestFields, asker: number): Promise<CheckedRequest> {
  const client = await clients.find(q.client_id, asker);
  if (client.kind === "cli" ? !isCliRedirect(q.redirect_uri) : !redirectAllowed(client.redirectUris, q.redirect_uri)) {
    throw new ClientError(
      client.kind === "cli"
        ? "The CLI must be sent back to itself, on 127.0.0.1."
        : `It asked to send your answer to ${q.redirect_uri.slice(0, 300)}, which isn't one of the addresses its document declares.`,
    );
  }
  const back = (code: string, message: string) =>
    new RedirectError(code, message, answerUrl(q.redirect_uri, { error: code, error_description: message, state: q.state }, issuerOf(config)));
  // An app says what it wants (RFC 6749 §4.1.1); the CLI only ever wants a code
  if (q.response_type === undefined && client.kind === "app") throw back("invalid_request", 'Say response_type: this server gives "code".');
  if (q.response_type !== undefined && q.response_type !== "code") throw back("unsupported_response_type", 'Only the "code" response is supported.');
  if (q.code_challenge_method !== "S256") throw back("invalid_request", "Only PKCE with S256 is accepted.");
  if (!q.code_challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge)) throw back("invalid_request", "The code challenge is not valid.");
  const words = (q.scope ?? "").split(" ").filter(Boolean);
  const unknown = words.find((w) => w !== OFFLINE_ACCESS && !(SCOPES as readonly string[]).includes(w));
  if (client.kind === "app" && unknown) throw back("invalid_scope", `Unknown scope "${unknown.slice(0, 100)}": this server gives ${SCOPES.join(" or ")}.`);
  if (client.kind === "app" && q.resource !== undefined && !isMcpResource(config, q.resource)) {
    throw back("invalid_target", `This server gives access only to its MCP endpoint, ${mcpResource(config)}.`);
  }
  // Asking for nothing in particular is asking for what there is: the person chooses on the page anyway
  const named = words.filter((w) => w !== OFFLINE_ACCESS);
  return {
    client,
    redirectUri: q.redirect_uri,
    codeChallenge: q.code_challenge,
    state: q.state,
    asks: named.length && !named.includes("write") ? "read" : "write",
    resource: mcpResource(config),
  };
}
