// Serves the files of the extensions installed with this server, at /x/<extension>/<path>: their pages, scripts,
// styles, data and fonts, for the browser to run in a sandboxed frame. Nothing here runs them.
//
// Only a file inside a working extension's folder (links resolved, never out of it), never a hidden one, and only the
// kinds a page needs. Every answer says `sandbox` in its CSP, as the frame the web app puts it in does: a page opened
// on its own still has an origin of its own (opaque), so it never reads the session's cookie nor calls /v1 as the
// person. Its files are the extension's public code, with no session involved, so anyone may fetch them
// (access-control-allow-origin), the sandboxed page first: its origin is opaque, so to the browser its own files are
// another origin's.

import { EXTENSION_FILES_PREFIX } from "@fontego/core";
import type { Config } from "../config.ts";
import { fileInside, safeSegments, servedExtension } from "./extensions.ts";

/** What a view's page may load, by the file's extension; any other kind isn't served. */
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  wasm: "application/wasm",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  woff2: "font/woff2",
  txt: "text/plain; charset=utf-8",
};

/**
 * The policy of every extension file. `sandbox` without allow-same-origin gives the page an opaque origin, whether
 * the web app frames it (with the same sandbox) or someone opens it on its own; `'self'` still names this server, so
 * the page loads its own scripts, styles, WebAssembly and workers, and fetches its own files. Nothing goes anywhere
 * else: no connections, forms or other sites' scripts. Only this server's pages may frame it.
 */
export const EXTENSION_CSP =
  "sandbox allow-scripts allow-downloads; default-src 'none'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; " +
  "worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";

const HEADERS: Record<string, string> = {
  "content-security-policy": EXTENSION_CSP,
  "access-control-allow-origin": "*",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-cache",
  "x-robots-tag": "noindex, nofollow",
};

const notFound = () => new Response("Not found", { status: 404, headers: { ...HEADERS, "content-type": "text/plain; charset=utf-8" } });

/** The segments of a path as the address carries them, decoded; null when one is badly encoded. */
function decodedSegments(raw: string): string[] | null {
  try {
    return raw.split("/").map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
}

/** Whether an address is an extension's file: everything under /x/. */
export const isExtensionPath = (path: string) => path.startsWith(EXTENSION_FILES_PREFIX);

/** Extensions' files, while `on` says extensions are on (they are in beta: off, nothing of them is served). */
export function createExtensionFiles(config: Config, on: () => boolean = () => true): (req: Request) => Response {
  return (req) => {
    if (!on()) return notFound();
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { ...HEADERS, allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" } });
    }
    // The raw path: a %2F stays inside its segment, so it can't make a new one
    const raw = new URL(req.url).pathname.slice(EXTENSION_FILES_PREFIX.length);
    const all = decodedSegments(raw);
    if (!all || all.length < 2) return notFound();
    const [id, ...rest] = all as [string, ...string[]];
    const segments = safeSegments(rest.join("/"));
    // A decoded segment with a slash in it would have walked into another folder: refused, as a hidden or empty one
    if (!segments || segments.length !== rest.length) return notFound();
    const type = TYPES[segments.at(-1)!.split(".").pop()!.toLowerCase()];
    if (!type || !segments.at(-1)!.includes(".")) return notFound();
    const ext = servedExtension(config, id);
    if (!ext) return notFound();
    const file = fileInside(ext.dir!, segments);
    if (!file) return notFound();
    // A version of the file in its name, so a browser asks again cheaply (no-cache) and gets 304 while it is the same
    const etag = `"${file.size.toString(16)}-${Math.trunc(file.mtimeMs).toString(16)}"`;
    const headers = { ...HEADERS, "content-type": type, etag };
    const asked = req.headers.get("if-none-match");
    if (asked && asked.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) return new Response(null, { status: 304, headers });
    if (req.method === "HEAD") return new Response(null, { headers: { ...headers, "content-length": String(file.size) } });
    return new Response(Bun.file(file.path), { headers });
  };
}
