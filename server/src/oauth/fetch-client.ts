// Reading an app's client ID metadata document (CIMD): the server fetches a URL that someone outside chose, so it must
// not become a way into the networks around it (SSRF) nor a way to make it read anything big or slow.
//
// - https only, on the port the URL says (443 unless another), never following a redirect;
// - the host resolved here and every address checked public (network.ts, the special-use addresses of RFC 6890
//   among them); the connection goes to those very addresses (node:https's lookup), so DNS can't swap them;
// - Accept: application/json, and only a 200 with a JSON type is a document;
// - 5 KB read at most (what the CIMD draft recommends) and 5 seconds in all.

import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { LookupAddress } from "node:dns";
import { VERSION } from "../config.ts";
import { isPrivateAddress, lookupAll } from "../network.ts";

/** What a fetch brought: the document's text and how long it may be kept (Cache-Control's max-age, in seconds) */
export interface FetchedDocument {
  body: string;
  maxAge: number | null;
}

/** Why a document couldn't be read: said to the person on the consent page, never sent anywhere else */
export class ClientFetchError extends Error {}

/** Reads a client's document: the real one below, or a stand-in the tests give the context. */
export type DocumentFetcher = (url: string) => Promise<FetchedDocument>;

export const MAX_DOCUMENT_BYTES = 5 * 1024;
const TIMEOUT_MS = 5000;

/** max-age of a Cache-Control header, or null when it doesn't say (or says not to keep it: then 0) */
export function maxAgeOf(cacheControl: string | undefined): number | null {
  if (!cacheControl) return null;
  const v = cacheControl.toLowerCase();
  if (/(^|,)\s*(no-store|no-cache)\b/.test(v)) return 0;
  const m = /(^|,)\s*max-age\s*=\s*"?(\d+)"?/.exec(v);
  return m ? Number(m[2]) : null;
}

/** The addresses of a host, every one public, or an error that says why not. */
async function publicAddresses(host: string, allowPrivate: boolean, lookupHost: (host: string) => Promise<string[]>): Promise<LookupAddress[]> {
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await lookupHost(host);
  } catch {
    throw new ClientFetchError(`${host} doesn't resolve from this server.`);
  }
  if (!addresses.length) throw new ClientFetchError(`${host} doesn't resolve from this server.`);
  const inside = allowPrivate ? undefined : addresses.find(isPrivateAddress);
  if (inside) throw new ClientFetchError(`${host} is on a private network (${inside}); an app's document must be on the public internet.`);
  return addresses.map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 }));
}

/**
 * Fetches a client's metadata document from the public internet. `allowPrivate`, `ca` and `lookupHost` exist for
 * tests, which serve a document over https on this machine with a certificate of their own, or play a slow name
 * server; the server never sets them.
 */
export function fetchClientDocument(
  url: string,
  opts: { allowPrivate?: boolean; ca?: string; timeoutMs?: number; lookupHost?: (host: string) => Promise<string[]> } = {},
): Promise<FetchedDocument> {
  const u = new URL(url);
  if (u.protocol !== "https:") return Promise.reject(new ClientFetchError("An app's document is only read over https."));
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const ms = opts.timeoutMs ?? TIMEOUT_MS;
  const deadline = Date.now() + ms;
  const late = () => new ClientFetchError(`It didn't answer within ${ms / 1000} seconds.`);
  // The deadline counts from here: a name server that takes its time holds nobody's turn longer than the rest
  let stop: ReturnType<typeof setTimeout> | undefined;
  const resolved = Promise.race([
    publicAddresses(host, !!opts.allowPrivate, opts.lookupHost ?? lookupAll),
    new Promise<never>((_, reject) => (stop = setTimeout(() => reject(late()), ms))),
  ]).finally(() => clearTimeout(stop));
  return resolved.then(
    (addresses) =>
      new Promise<FetchedDocument>((resolve, reject) => {
        let done = false;
        const finish = (e: Error | null, value?: FetchedDocument) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (e) reject(e instanceof ClientFetchError ? e : new ClientFetchError(`It couldn't be read: ${e.message}.`));
          else resolve(value!);
        };
        const req = https.get(
          u,
          {
            headers: { accept: "application/json", "user-agent": `fontego-server/${VERSION} (client metadata)` },
            // The very addresses checked above, whatever DNS says by now
            lookup: ((_host, options, cb) =>
              options?.all ? cb(null, addresses as never) : cb(null, addresses[0]!.address, addresses[0]!.family)) as LookupFunction,
            ca: opts.ca,
            agent: false,
          },
          (res) => {
            const status = res.statusCode ?? 0;
            if (status >= 300 && status < 400) {
              res.resume();
              return finish(new ClientFetchError("It answered with a redirect; an app's document must be served at its own address."));
            }
            if (status !== 200) {
              res.resume();
              return finish(new ClientFetchError(`It answered ${status}, not the document.`));
            }
            if (!/json/i.test(String(res.headers["content-type"] ?? ""))) {
              res.resume();
              return finish(new ClientFetchError("It isn't served as JSON."));
            }
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > MAX_DOCUMENT_BYTES) {
                // Said first: destroying the request may end the response at once, which would take it for whole
                finish(new ClientFetchError(`It is bigger than ${MAX_DOCUMENT_BYTES / 1024} KB.`));
                return req.destroy();
              }
              chunks.push(chunk);
            });
            res.on("end", () => finish(null, { body: Buffer.concat(chunks).toString("utf8"), maxAge: maxAgeOf(res.headers["cache-control"]) }));
            res.on("error", (e) => finish(e));
          },
        );
        const timer = setTimeout(() => {
          finish(late());
          req.destroy();
        }, Math.max(0, deadline - Date.now()));
        req.on("error", (e) => finish(e));
      }),
  );
}
