// Who a client of this authorization server is. Two kinds:
//
// - the fontego CLI (`fontego-cli`), built in: a public client that goes back to 127.0.0.1 or uses the device flow,
//   and gets a session of its person;
// - an app (an MCP client such as claude.ai or Claude Code), known by a client ID metadata document (CIMD): its client
//   id is the https URL of a JSON document that says its name and where it may be sent back. It gets a connected app
//   (apps.ts). The document is read when a person signed in to the web app is shown the request, never for anyone
//   else, and kept for a while.
//
// There is no dynamic registration: every client that matters today has a document, and the MCP specification
// deprecates registration. A client without one can't connect.

import { CLI_CLIENT_ID } from "@fontego/core";
import { AttemptLimiter } from "../accounts/limiter.ts";
import { ApiError } from "../errors.ts";
import { WorkGate } from "../work-gate.ts";
import { ClientFetchError, type DocumentFetcher } from "./fetch-client.ts";

/** An app, as its document describes it once checked */
export interface AppClient {
  /** Its client id: the URL of its document, exactly as it gave it */
  id: string;
  /** As it calls itself (not checked: the page shows `host` beside it) */
  name: string;
  /** The host its document is on: the part of who it is that was checked */
  host: string;
  redirectUris: string[];
  /** Whether it asks for refresh tokens (its grant_types name refresh_token) */
  refresh: boolean;
}

export type Client = { kind: "cli"; id: typeof CLI_CLIENT_ID } | ({ kind: "app" } & AppClient);

/** Why a client can't connect: the page says it, and nothing goes back to the client (RFC 6749 §4.1.2.1). */
export class ClientError extends Error {}

const LOOPBACK_HOSTS = ["127.0.0.1", "[::1]", "localhost"];
const MAX_NAME = 100;
const MAX_REDIRECTS = 10;
/**
 * What a name shown on the consent page can't hold: control characters, and invisible ones (format characters such as
 * zero-width spaces and direction marks, and line or paragraph separators) that could make it look like another
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** Whether an address goes back to the person's own computer (RFC 8252 §7.3): plain http to a loopback host. */
export function isLoopback(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === "http:" && LOOPBACK_HOSTS.includes(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** The CLI's way back: the browser to its port on this computer (any port, any path). */
export const isCliRedirect = (uri: string) => isLoopback(uri) && new URL(uri).port !== "";

/**
 * Why a client id can't be the URL of a metadata document, or null (CIMD §3): https, no user, a path other than /,
 * no dot segments and no fragment; never this server's own issuer or MCP endpoint, which would make the names in
 * tokens ambiguous (§10.1).
 */
export function clientIdProblem(id: string, ownUrls: string[]): string | null {
  let u: URL;
  try {
    u = new URL(id);
  } catch {
    return "it isn't a URL";
  }
  if (u.protocol !== "https:") return "it isn't an https address";
  if (u.username || u.password) return "it carries a user name";
  if (id.includes("#")) return "it has a fragment (#)";
  const rawPath = id.replace(/^https:\/\/[^/?#]*/i, "").split(/[?#]/)[0] ?? "";
  if (rawPath === "" || rawPath === "/") return "it has no path: a document can't be the root of a site";
  if (rawPath.split("/").some((s) => [".", ".."].includes(decodeSegment(s)))) return "it has . or .. in its path";
  if (ownUrls.includes(id)) return "it is this server's own address";
  return null;
}

const decodeSegment = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Why an app may not be sent back to an address, or null: only https, or http to this computer (loopback). */
export function redirectProblem(uri: string): string | null {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return `${uri} isn't a URL`;
  }
  if (uri.includes("#")) return `${uri} has a fragment (#)`;
  if (u.username || u.password) return `${uri} carries a user name`;
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:" && LOOPBACK_HOSTS.includes(u.hostname)) return null;
  return `${uri} is neither https nor this computer (http to 127.0.0.1, [::1] or localhost)`;
}

/**
 * Whether an app may be sent back to `asked`: exactly one of the addresses its document declares; on this computer
 * the port is left out of the comparison, since a native app listens on whichever is free (RFC 8252 §7.3).
 */
export function redirectAllowed(declared: string[], asked: string): boolean {
  if (redirectProblem(asked)) return false;
  if (declared.includes(asked)) return true;
  if (!isLoopback(asked)) return false;
  const a = new URL(asked);
  return declared.some((d) => {
    if (!isLoopback(d)) return false;
    const u = new URL(d);
    return u.protocol === a.protocol && u.hostname === a.hostname && u.pathname === a.pathname && u.search === a.search;
  });
}

const stringList = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null);

/** Checks a client's document as it was read: what CIMD and the MCP specification require, and what this server takes. */
export function parseClientDocument(id: string, body: string): AppClient {
  let doc: Record<string, unknown>;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    doc = parsed as Record<string, unknown>;
  } catch {
    throw new ClientError("Its document isn't a JSON object.");
  }
  if (doc.client_id !== id) throw new ClientError("Its document names another client id than the address it is at.");
  const name = typeof doc.client_name === "string" ? doc.client_name.trim() : "";
  if (!name) throw new ClientError("Its document doesn't say its name (client_name).");
  if (name.length > MAX_NAME || UNSEEN.test(name)) throw new ClientError(`Its name must be one line of at most ${MAX_NAME} visible characters.`);
  const redirects = stringList(doc.redirect_uris);
  if (!redirects?.length) throw new ClientError("Its document doesn't say where it may be sent back (redirect_uris).");
  if (redirects.length > MAX_REDIRECTS) throw new ClientError(`Its document declares more than ${MAX_REDIRECTS} addresses to go back to.`);
  for (const r of redirects) {
    const problem = redirectProblem(r);
    if (problem) throw new ClientError(`One of the addresses it may be sent back to can't be used: ${problem}.`);
  }
  const grants = doc.grant_types === undefined ? ["authorization_code"] : stringList(doc.grant_types);
  if (!grants?.includes("authorization_code")) throw new ClientError("Its document doesn't use the authorization code grant, the only way an app connects here.");
  const responses = doc.response_types === undefined ? ["code"] : stringList(doc.response_types);
  if (!responses?.includes("code")) throw new ClientError('Its document doesn\'t take the "code" response.');
  // A public client: a document is public, so it can't hold a shared secret (CIMD §4.1), and this server takes no
  // other way to authenticate a client
  if ("client_secret" in doc) throw new ClientError("Its document holds a client secret, which a public document must never hold.");
  const method = doc.token_endpoint_auth_method;
  const methods = doc.token_endpoint_auth_methods_supported === undefined ? null : stringList(doc.token_endpoint_auth_methods_supported);
  if ((method !== undefined && method !== "none") || (methods && !methods.includes("none"))) {
    throw new ClientError("It authenticates in a way this server doesn't take: only public clients (token_endpoint_auth_method none) connect here.");
  }
  return { id, name, host: new URL(id).host, redirectUris: redirects, refresh: grants.includes("refresh_token") };
}

/** How long a document is kept: what its Cache-Control says, between five minutes and a day; an hour if it says nothing */
const keepSeconds = (maxAge: number | null) => Math.min(86_400, Math.max(300, maxAge ?? 3600));
/** Documents kept at most, the ones used longest ago going first */
const CACHE_SIZE = 256;
/** Documents one person can have read from outside, in ten minutes */
export const LOOKUPS_PER_PERSON = { max: 20, windowMs: 10 * 60_000 };

/**
 * The clients this server knows: the CLI, and apps by their documents, kept for a while. Reading one from outside
 * waits its turn (four at a time) and counts against the person who asked, so the consent page can't be used to make
 * the server fetch URLs for someone.
 */
export class ClientDirectory {
  private readonly cache = new Map<string, { client: AppClient; until: number }>();
  private readonly gate = new WorkGate(4, 16, "Too many apps are being looked up at once. Try again in a moment.");
  private readonly lookups = new AttemptLimiter(LOOKUPS_PER_PERSON.max, LOOKUPS_PER_PERSON.windowMs);

  constructor(
    private readonly fetchDocument: DocumentFetcher,
    /** This server's own addresses (its issuer, its MCP endpoint), which no client may take */
    private readonly ownUrls: () => string[],
  ) {}

  /** A client by its id, reading its document when it isn't kept; `asker` is the person on the page. */
  async find(id: string, asker: number): Promise<Client> {
    if (id === CLI_CLIENT_ID) return { kind: "cli", id };
    const problem = clientIdProblem(id, this.ownUrls());
    if (problem) throw new ClientError(`"${id.slice(0, 200)}" can't be an app's client id: ${problem}. An app is known by the https address of its metadata document.`);
    const kept = this.cache.get(id);
    if (kept && kept.until > Date.now()) {
      this.cache.delete(id); // last used goes last
      this.cache.set(id, kept);
      return { kind: "app", ...kept.client };
    }
    const key = String(asker);
    const wait = this.lookups.wait(key);
    if (wait > 0) throw new ApiError(429, "too_many_requests", `Too many apps looked up. Try again in ${Math.ceil(wait / 60_000)} minutes.`);
    const fetched = await this.gate.run(() => {
      // Counted once its turn comes: a server too busy to read it costs the person nothing
      this.lookups.fail(key);
      return this.fetchDocument(id).catch((e: unknown) => {
        throw new ClientError(`Its document couldn't be read from ${new URL(id).host}: ${e instanceof ClientFetchError ? e.message : "it failed"}`);
      });
    });
    const client = parseClientDocument(id, fetched.body);
    this.cache.delete(id);
    this.cache.set(id, { client, until: Date.now() + keepSeconds(fetched.maxAge) * 1000 });
    while (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!);
    return { kind: "app", ...client };
  }
}
