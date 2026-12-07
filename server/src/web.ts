// Serves the web app (packages/web): one HTML page, one bundled script, one stylesheet and the icon.
// The script is bundled on first request, so a code change only needs a restart.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { iconSvg } from "../../web/src/brand.ts";
import { VERSION } from "./config.ts";

const WEB_ROOT = join(import.meta.dir, "../../web");

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; " +
    // The views of extensions, served by this server at /x/ and sandboxed (extensions/files.ts)
    "frame-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cache-control": "no-cache",
  // A private place behind a sign-in: nothing in it is for search engines.
  "x-robots-tag": "noindex, nofollow",
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The app icon (the symbol on its tile, web/src/brand.ts) with the version in the bottom-right corner. */
const favicon = (): string => iconSvg(VERSION);

/**
 * The icon's fingerprint, in its address on the page (`/favicon.svg?v=…`). Browsers keep a site's favicon by its
 * address for a long time, past reloads, so a new icon (a new logo, or the next version drawn in it) needs a new
 * address to be shown at all.
 */
const fingerprint = (body: string): string => createHash("sha256").update(body).digest("hex").slice(0, 12);

interface Assets {
  html: string;
  js: string;
  css: string;
  icon: string;
  iconTag: string;
}

/**
 * `name`: the instance's visible name, read on every page, since an admin can change it while the server runs; `beta`:
 * the parts in beta that are on here, read the same way (the page shows nothing of the others).
 */
export function createWeb(name: () => string, beta: () => string[] = () => []): (req: Request) => Promise<Response> {
  let assets: Promise<Assets> | null = null;

  const load = async (): Promise<Assets> => {
    const build = await Bun.build({ entrypoints: [join(WEB_ROOT, "src/main.ts")], target: "browser", minify: true });
    if (!build.success) throw new Error(`web build failed: ${build.logs.map((l) => l.message).join("; ")}`);
    const icon = favicon();
    const iconTag = fingerprint(icon);
    const html = readFileSync(join(WEB_ROOT, "index.html"), "utf8").replaceAll("{{VERSION}}", VERSION).replaceAll("{{ICON}}", iconTag);
    return { html, js: await build.outputs[0]!.text(), css: readFileSync(join(WEB_ROOT, "app.css"), "utf8"), icon, iconTag };
  };

  return async (req) => {
    if (!existsSync(join(WEB_ROOT, "index.html"))) return new Response("Not found", { status: 404 });
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    assets ??= load().catch((e) => {
      assets = null;
      throw e;
    });
    const a = await assets;
    const path = new URL(req.url).pathname;
    const send = (body: string, type: string, headers: Record<string, string> = {}) =>
      new Response(body, { headers: { "content-type": type, ...SECURITY_HEADERS, ...headers } });
    if (path === "/app.js") return send(a.js, "text/javascript; charset=utf-8");
    if (path === "/app.css") return send(a.css, "text/css; charset=utf-8");
    // Asked for by the address the page gives, it never changes: kept for a year. Without it (or an old one), checked
    // every time, as the rest.
    if (path === "/favicon.svg")
      return send(a.icon, "image/svg+xml", new URL(req.url).searchParams.get("v") === a.iconTag ? { "cache-control": "public, max-age=31536000, immutable" } : {});
    if (path === "/robots.txt") return send("User-agent: *\nDisallow: /\n", "text/plain; charset=utf-8");
    if (path === "/" || path === "/index.html")
      return send(a.html.replaceAll("{{NAME}}", () => escapeHtml(name())).replaceAll("{{BETA}}", () => escapeHtml(beta().join(" "))), "text/html; charset=utf-8");
    // Addresses the CLI sends people to; the pages themselves live in the app, under #.
    const search = new URL(req.url).search;
    const to = (location: string) => new Response(null, { status: 302, headers: { location, ...SECURITY_HEADERS } });
    if (path === "/oauth/authorize") return to(`/#/authorize${search}`);
    if (path === "/device") return to(`/#/device${search}`);
    return new Response("Not found", { status: 404, headers: SECURITY_HEADERS });
  };
}
