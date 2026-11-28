// Serves the web app (packages/web): one HTML page, one bundled script, one stylesheet and the icon.
// The script is bundled on first request, so a code change only needs a restart.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "./config.ts";

const WEB_ROOT = join(import.meta.dir, "../../web");

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; " +
    "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cache-control": "no-cache",
  // A private place behind a sign-in: nothing in it is for search engines.
  "x-robots-tag": "noindex, nofollow",
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A plain folder mark with the version, small and grey, in the bottom-right corner. */
function favicon(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect x="4" y="4" width="56" height="56" rx="14" fill="#1f2328"/>
  <path d="M16 22a4 4 0 0 1 4-4h8l4 5h12a4 4 0 0 1 4 4v15a4 4 0 0 1-4 4H20a4 4 0 0 1-4-4z" fill="#e6e8eb"/>
  <text x="58" y="60" text-anchor="end" font-family="ui-monospace,monospace" font-size="9" fill="#9aa1a9" fill-opacity="0.85">${escapeHtml(VERSION)}</text>
</svg>`;
}

interface Assets {
  html: string;
  js: string;
  css: string;
  icon: string;
}

/** `name`: the instance's visible name, read on every page, since an admin can change it while the server runs. */
export function createWeb(name: () => string): (req: Request) => Promise<Response> {
  let assets: Promise<Assets> | null = null;

  const load = async (): Promise<Assets> => {
    const build = await Bun.build({ entrypoints: [join(WEB_ROOT, "src/main.ts")], target: "browser", minify: true });
    if (!build.success) throw new Error(`web build failed: ${build.logs.map((l) => l.message).join("; ")}`);
    const html = readFileSync(join(WEB_ROOT, "index.html"), "utf8").replaceAll("{{VERSION}}", VERSION);
    return { html, js: await build.outputs[0]!.text(), css: readFileSync(join(WEB_ROOT, "app.css"), "utf8"), icon: favicon() };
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
    const send = (body: string, type: string) => new Response(body, { headers: { "content-type": type, ...SECURITY_HEADERS } });
    if (path === "/app.js") return send(a.js, "text/javascript; charset=utf-8");
    if (path === "/app.css") return send(a.css, "text/css; charset=utf-8");
    if (path === "/favicon.svg") return send(a.icon, "image/svg+xml");
    if (path === "/robots.txt") return send("User-agent: *\nDisallow: /\n", "text/plain; charset=utf-8");
    if (path === "/" || path === "/index.html") return send(a.html.replaceAll("{{NAME}}", escapeHtml(name())), "text/html; charset=utf-8");
    // Addresses the CLI sends people to; the pages themselves live in the app, under #.
    const search = new URL(req.url).search;
    const to = (location: string) => new Response(null, { status: 302, headers: { location, ...SECURITY_HEADERS } });
    if (path === "/oauth/authorize") return to(`/#/authorize${search}`);
    if (path === "/device") return to(`/#/device${search}`);
    return new Response("Not found", { status: 404, headers: SECURITY_HEADERS });
  };
}
