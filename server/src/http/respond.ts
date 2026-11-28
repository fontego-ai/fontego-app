// JSON answers and request bodies.

import { ApiError, badRequest } from "../errors.ts";

/**
 * Headers on every API answer. A file's bytes come back as they are, so no browser may run them, sniff them into
 * something else or frame them; and nothing here is for search engines.
 */
export const API_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
};

/**
 * Data an operation answers with a status of its choosing (`reply(result, 201)`), still checked against the type the
 * operation declares; the router turns it into JSON. Not a Response, which would let anything through.
 */
export class Reply<T> {
  constructor(
    readonly data: T,
    readonly status: number,
    /** Headers of its own, such as a cookie it clears */
    readonly headers: Record<string, string> = {},
  ) {}
}

export const reply = <T>(data: T, status: number, headers?: Record<string, string>) => new Reply(data, status, headers);

export const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data, null, 2) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

/**
 * The most a request's body may hold, unless its operation carries files (`carriesFiles`): names, lists, settings,
 * passwords. Anyone may send a body to a public operation, and a big one costs memory several times its size once
 * parsed, so it is refused before it is read whole.
 */
export const BODY_BYTES = 1024 * 1024;

/** The most a body that carries files may hold (a change set, one file, a photo): twice the largest file, 64 MiB at least. */
export const filesBodyBytes = (maxFileBytes: number) => Math.max(maxFileBytes * 2, 64 * 1024 * 1024);

const tooLarge = (limit: number) =>
  new ApiError(413, "body_too_large", `The body is bigger than this endpoint takes (${Math.floor(limit / 1024)} KiB).`, "Send less at once: sync sends a change set in batches.");

/**
 * A request's body as text, never more than `limit` bytes: refused by its Content-Length before anything is read, and
 * otherwise as soon as what came passes it, without reading the rest.
 */
export async function readText(req: Request, limit = BODY_BYTES): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (declared > limit) throw tooLarge(limit);
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw tooLarge(limit);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A JSON or form-encoded body (OAuth clients send forms, RFC 6749); an empty body counts as {}. */
export async function readBody(req: Request, limit = BODY_BYTES): Promise<unknown> {
  if ((req.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(await readText(req, limit)));
  }
  return readJson(req, limit);
}

/**
 * The request's JSON body, at most `limit` bytes; an empty body counts as {}. It must say it is JSON: a form on
 * another site can send a plain-text body without asking, but not one marked application/json, so this keeps other
 * sites from signing a browser in, or asking for links, on someone's behalf.
 */
export async function readJson(req: Request, limit = BODY_BYTES): Promise<unknown> {
  const text = await readText(req, limit);
  if (text.trim() === "") return {};
  const type = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json" && !/^application\/[a-z0-9.+-]+\+json$/.test(type)) {
    throw new ApiError(415, "unsupported_media_type", "The body must be JSON, sent with Content-Type: application/json.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest("invalid_json", "The body is not valid JSON.");
  }
}
