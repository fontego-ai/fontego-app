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

/** A JSON or form-encoded body (OAuth clients send forms, RFC 6749); an empty body counts as {}. */
export async function readBody(req: Request): Promise<unknown> {
  if ((req.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(await req.text()));
  }
  return readJson(req);
}

/**
 * The request's JSON body; an empty body counts as {}. It must say it is JSON: a form on another site can send a
 * plain-text body without asking, but not one marked application/json, so this keeps other sites from signing a
 * browser in, or asking for links, on someone's behalf.
 */
export async function readJson(req: Request): Promise<unknown> {
  const text = await req.text();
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
