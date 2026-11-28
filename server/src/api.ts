// The HTTP API. Everything any client does (CLI, MCP, web, scripts, agents) goes through here.

import { looksLikeText, normalizePath, normalizePrefix, PathError, roleAtLeast, ROLES, type Role, type WorkspaceInfo } from "@fontego/core";
import { applyChangeSet, parseChangeSet, WriteQueue } from "./changes.ts";
import { VERSION, type Config } from "./config.ts";
import { SLUG, type Principal, type Store, type WorkspaceRow } from "./db.ts";
import { ApiError, badRequest, forbidden, notFound } from "./errors.ts";
import { EventBus, sseStream } from "./events.ts";
import { bearerToken, cookieToken, SESSION_COOKIE, type IdentityProvider } from "./identity.ts";
import type { RepoStore } from "./storage/types.ts";

export interface AppContext {
  config: Config;
  store: Store;
  repos: RepoStore;
  identity: IdentityProvider;
  bus: EventBus;
  queue: WriteQueue;
}

interface Call {
  req: Request;
  url: URL;
  me: Principal;
  ctx: AppContext;
  server?: { timeout?: (req: Request, seconds: number) => void };
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data, null, 2) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

const INDEX = {
  name: "workspaces server",
  version: VERSION,
  auth: "Authorization: Bearer <token>",
  endpoints: [
    "GET    /v1/health",
    "GET    /v1/me",
    "GET    /v1/workspaces?category=",
    "POST   /v1/workspaces                         {slug, name?, description?, category?}   (server admin)",
    "GET    /v1/workspaces/{ws}",
    "PATCH  /v1/workspaces/{ws}                    {name?, description?, category?}         (workspace admin)",
    "GET    /v1/workspaces/{ws}/members",
    "PUT    /v1/workspaces/{ws}/members/{email}    {role: reader|editor|admin}              (workspace admin)",
    "DELETE /v1/workspaces/{ws}/members/{email}                                             (workspace admin)",
    "GET    /v1/workspaces/{ws}/tree?path=&rev=&recursive=1",
    "GET    /v1/workspaces/{ws}/files/{path}?rev=&meta=1",
    "GET    /v1/workspaces/{ws}/history?path=&limit=",
    "GET    /v1/workspaces/{ws}/sync?since={commit}",
    "GET    /v1/workspaces/{ws}/search?q=&path=&limit=",
    "POST   /v1/workspaces/{ws}/changes            {baseCommit, message, ops[]}             (editor)",
    "GET    /v1/workspaces/{ws}/events             Server-Sent Events: ready, commit",
    "GET    /v1/users                                                                       (server admin)",
    "POST   /v1/users                              {email, name?, isAdmin?}                 (server admin)",
    "POST   /v1/users/{email}/tokens               {label?, kind?: person|agent}            (server admin)",
  ],
  writing:
    "A change set holds whole files. Each put/delete/move carries baseHash: the Git blob hash of the version you started " +
    "from (null for a new file). Text changed on both sides is merged; real conflicts return 409 and nothing is written.",
};

async function info(repos: RepoStore, row: WorkspaceRow, role: Role | null): Promise<WorkspaceInfo> {
  const head = await repos.head(row.slug);
  const last = head ? (await repos.log(row.slug, { rev: head, limit: 1 }))[0] : undefined;
  return {
    slug: row.slug,
    name: row.name,
    description: row.description,
    category: row.category,
    createdAt: row.created_at,
    head,
    role,
    updatedAt: last?.date ?? null,
    updatedBy: last ? last.author.name || last.author.email : null,
  };
}

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw badRequest("invalid_json", "The body is not valid JSON.");
  }
}

function prefixParam(url: URL, name = "path"): string {
  try {
    return normalizePrefix(url.searchParams.get(name));
  } catch (e) {
    if (e instanceof PathError) throw badRequest(e.code, e.message, e.hint);
    throw e;
  }
}

/** Resolves the workspace and the caller's role. Non-members get 404, so existence doesn't leak. */
function access(c: Call, slug: string, needed: Role): { row: WorkspaceRow; role: Role } {
  const row = c.ctx.store.workspace(slug);
  const role: Role | null = row ? (c.me.user.isAdmin ? "admin" : c.ctx.store.roleOf(row.id, c.me.user.id)) : null;
  if (!row || !role) throw notFound(`No workspace "${slug}" for you.`, "List yours with GET /v1/workspaces (or `fontego workspaces`).");
  if (!roleAtLeast(role, needed)) {
    throw forbidden(`You are ${role} in "${slug}"; this needs ${needed}.`, `Ask an admin of "${slug}" to make you ${needed}.`);
  }
  return { row, role };
}

function requireServerAdmin(c: Call) {
  if (!c.me.user.isAdmin) throw forbidden("Only a server admin can do this.");
}

async function rev(c: Call, slug: string): Promise<string | null> {
  const asked = c.url.searchParams.get("rev");
  if (!asked) return c.ctx.repos.head(slug);
  const r = await c.ctx.repos.resolve(slug, asked);
  if (!r) throw notFound(`Revision ${asked} doesn't exist in "${slug}".`);
  return r;
}

async function workspaceRoute(c: Call, slug: string, rest: string[]): Promise<Response> {
  const { req, url, ctx } = c;
  const m = req.method;
  const repos = ctx.repos;
  const sub = rest[0] ?? "";

  if (sub === "" && m === "GET") {
    const { row, role } = access(c, slug, "reader");
    return json(await info(repos, row, role));
  }
  if (sub === "" && m === "PATCH") {
    access(c, slug, "admin");
    const b = (await readJson(req)) as Record<string, unknown>;
    const pick = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : undefined);
    ctx.store.updateWorkspace(slug, { name: pick("name"), description: pick("description"), category: pick("category") });
    const { row, role } = access(c, slug, "reader");
    return json(await info(repos, row, role));
  }

  if (sub === "members") {
    const email = rest[1] ? decodeURIComponent(rest[1]) : undefined;
    if (!email && m === "GET") {
      const { row } = access(c, slug, "reader");
      return json({ members: ctx.store.members(row.id) });
    }
    if (email && (m === "PUT" || m === "DELETE")) {
      const { row } = access(c, slug, "admin");
      const user = ctx.store.userByEmail(email);
      if (!user) throw notFound(`No user ${email}.`, "A server admin creates users with POST /v1/users.");
      if (m === "DELETE") {
        ctx.store.removeMember(row.id, user.id);
        return json({ ok: true });
      }
      const b = (await readJson(req)) as { role?: unknown };
      if (typeof b.role !== "string" || !ROLES.includes(b.role as Role)) {
        throw badRequest("invalid_role", `role must be one of ${ROLES.join(", ")}.`);
      }
      ctx.store.setMember(row.id, user.id, b.role as Role);
      return json({ members: ctx.store.members(row.id) });
    }
  }

  if (sub === "tree" && m === "GET") {
    access(c, slug, "reader");
    const r = await rev(c, slug);
    if (!r) return json({ rev: null, entries: [] });
    const recursive = ["1", "true"].includes(url.searchParams.get("recursive") ?? "");
    return json({ rev: r, entries: await repos.tree(slug, r, prefixParam(url), recursive) });
  }

  if (sub === "files" && m === "GET") {
    access(c, slug, "reader");
    const raw = rest.slice(1).map(decodeURIComponent).join("/");
    if (!raw) throw badRequest("invalid_path", "Give a file path: /v1/workspaces/{ws}/files/{path}.");
    let path: string;
    try {
      path = normalizePath(raw);
    } catch (e) {
      if (e instanceof PathError) throw badRequest(e.code, e.message, e.hint);
      throw e;
    }
    const r = await rev(c, slug);
    const entry = r ? await repos.entry(slug, r, path) : null;
    if (!r || !entry) throw notFound(`${path} doesn't exist in "${slug}".`);
    if (entry.type === "tree") throw badRequest("is_folder", `${path} is a folder.`, "List it with /tree?path=...");
    const bytes = await repos.readBlob(slug, entry.hash);
    if (["1", "true"].includes(url.searchParams.get("meta") ?? "")) {
      return json({ path, hash: entry.hash, mode: entry.mode, size: bytes.length, rev: r, text: looksLikeText(bytes) });
    }
    return new Response(bytes, {
      headers: {
        "content-type": looksLikeText(bytes) ? "text/plain; charset=utf-8" : "application/octet-stream",
        "x-blob-hash": entry.hash,
        "x-file-mode": entry.mode,
        "x-rev": r,
        "cache-control": "no-store",
        ...(["1", "true"].includes(url.searchParams.get("download") ?? "")
          ? { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.split("/").pop() ?? "file")}` }
          : {}),
      },
    });
  }

  if (sub === "history" && m === "GET") {
    access(c, slug, "reader");
    const r = await rev(c, slug);
    if (!r) return json({ commits: [] });
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 500);
    const path = prefixParam(url) || undefined;
    return json({ commits: await repos.log(slug, { rev: r, path, limit }) });
  }

  if (sub === "sync" && m === "GET") {
    access(c, slug, "reader");
    const head = await repos.head(slug);
    const since = url.searchParams.get("since") || null;
    if (!head) return json({ head: null, since, reset: since !== null, changes: [] });
    if (since === head) return json({ head, since, reset: false, changes: [] });
    let from: string | null = null;
    if (since) {
      const known = await repos.resolve(slug, since);
      if (known && (await repos.isAncestor(slug, known, head))) from = known;
    }
    const reset = since !== null && from === null;
    return json({ head, since, reset: reset || since === null, changes: await repos.diff(slug, from, head) });
  }

  if (sub === "search" && m === "GET") {
    access(c, slug, "reader");
    const q = url.searchParams.get("q") ?? "";
    if (q.trim().length < 2) throw badRequest("invalid_query", "Search for at least 2 characters.");
    const head = await repos.head(slug);
    if (!head) return json({ hits: [] });
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 100) || 100, 1), 1000);
    return json({ hits: await repos.grep(slug, head, q, prefixParam(url), limit) });
  }

  if (sub === "changes" && m === "POST") {
    access(c, slug, "editor");
    const cs = parseChangeSet(await readJson(req));
    const client = cs.client || "api";
    const result = await applyChangeSet(
      repos,
      ctx.queue,
      slug,
      cs,
      { name: c.me.user.name || c.me.user.email, email: c.me.user.email },
      { Client: client, Token: `${c.me.token.label || c.me.token.id} (${c.me.token.kind})` },
      ctx.config.policy,
    );
    if (result.status === "committed") {
      ctx.store.recordChange({
        workspace: slug,
        commit: result.commit,
        parent: result.parent,
        userId: c.me.user.id,
        tokenId: c.me.token.id,
        client,
        paths: result.changes,
      });
      ctx.bus.publish({
        type: "commit",
        workspace: slug,
        commit: result.commit,
        parent: result.parent,
        author: { name: c.me.user.name, email: c.me.user.email },
        client,
        changes: result.changes.map(({ status, path }) => ({ status, path })),
        at: new Date().toISOString(),
      });
    }
    return json(result, result.status === "committed" ? 201 : 200);
  }

  if (sub === "events" && m === "GET") {
    access(c, slug, "reader");
    c.server?.timeout?.(req, 0);
    return new Response(sseStream(ctx.bus, slug), {
      headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" },
    });
  }

  throw notFound(`No route ${m} /v1/workspaces/${slug}/${rest.join("/")}.`, "GET /v1 lists every endpoint.");
}

async function route(c: Call): Promise<Response> {
  const { req, url, ctx } = c;
  const parts = url.pathname.split("/").filter(Boolean).slice(1); // drop "v1"
  const m = req.method;

  if (parts[0] === "me" && m === "GET") return json({ user: c.me.user, token: c.me.token });

  if (parts[0] === "session" && parts[1] === "code" && m === "POST") {
    // One-time code for opening the web app already signed in (fontego open). Valid two minutes.
    const { code, expiresAt } = ctx.store.createLoginCode(c.me.user.id);
    return json({ code, expiresAt, url: `${ctx.config.publicUrl.replace(/\/+$/, "")}/#/login?code=${code}` }, 201);
  }

  if (parts[0] === "workspaces" && parts.length === 1) {
    if (m === "GET") {
      const category = url.searchParams.get("category");
      const rows = ctx.store.listWorkspaces().filter((w) => !category || w.category === category);
      const out: WorkspaceInfo[] = [];
      for (const w of rows) {
        const role = c.me.user.isAdmin ? "admin" : ctx.store.roleOf(w.id, c.me.user.id);
        if (role) out.push(await info(ctx.repos, w, role));
      }
      return json({ workspaces: out });
    }
    if (m === "POST") {
      requireServerAdmin(c);
      const b = (await readJson(req)) as Record<string, unknown>;
      const slug = typeof b.slug === "string" ? b.slug : "";
      if (!SLUG.test(slug)) throw badRequest("invalid_slug", "slug: lowercase letters, digits and dashes, starting with a letter or digit.");
      if (ctx.store.workspace(slug)) throw new ApiError(409, "exists", `Workspace "${slug}" already exists.`);
      const pick = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : undefined);
      await ctx.repos.create(slug);
      const row = ctx.store.createWorkspace(slug, { name: pick("name"), description: pick("description"), category: pick("category") });
      ctx.store.setMember(row.id, c.me.user.id, "admin");
      return json(await info(ctx.repos, row, "admin"), 201);
    }
  }
  if (parts[0] === "workspaces" && parts[1]) return workspaceRoute(c, parts[1], parts.slice(2));

  if (parts[0] === "users") {
    requireServerAdmin(c);
    if (parts.length === 1 && m === "GET") {
      return json({ users: ctx.store.listUsers().map((u) => ({ id: u.id, email: u.email, name: u.name, isAdmin: u.is_admin === 1, disabled: u.disabled === 1 })) });
    }
    if (parts.length === 1 && m === "POST") {
      const b = (await readJson(req)) as Record<string, unknown>;
      if (typeof b.email !== "string") throw badRequest("invalid_body", "email is required.");
      if (ctx.store.userByEmail(b.email)) throw new ApiError(409, "exists", `User ${b.email} already exists.`);
      try {
        const u = ctx.store.createUser(b.email, typeof b.name === "string" ? b.name : "", b.isAdmin === true);
        return json({ id: u.id, email: u.email, name: u.name, isAdmin: u.is_admin === 1 }, 201);
      } catch (e) {
        throw badRequest("invalid_email", (e as Error).message);
      }
    }
    if (parts.length === 3 && parts[2] === "tokens" && m === "POST") {
      const user = ctx.store.userByEmail(decodeURIComponent(parts[1]!));
      if (!user) throw notFound(`No user ${decodeURIComponent(parts[1]!)}.`);
      const b = (await readJson(req)) as Record<string, unknown>;
      const kind = b.kind === "agent" ? "agent" : "person";
      const t = ctx.store.createToken(user.id, typeof b.label === "string" ? b.label : "", kind);
      return json({ id: t.id, token: t.token, kind, note: "Shown once. Store it now." }, 201);
    }
  }

  throw notFound(`No route ${m} ${url.pathname}.`, "GET /v1 lists every endpoint.");
}

const SESSION_DAYS = 30;

function sessionCookie(req: Request, ctx: AppContext, value: string, maxAge: number): string {
  const https =
    new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https" || ctx.config.publicUrl.startsWith("https:");
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${https ? "; Secure" : ""}`;
}

/** POST /v1/session {token} or {code}: opens a browser session. DELETE /v1/session: closes it. */
async function sessionRoute(req: Request, ctx: AppContext): Promise<Response> {
  if (req.method === "DELETE") {
    const current = cookieToken(req);
    if (current) {
      const p = ctx.store.principalForToken(current);
      if (p) ctx.store.revokeToken(p.token.id);
    }
    return json({ ok: true }, 200, { "set-cookie": sessionCookie(req, ctx, "", 0) });
  }
  const b = (await readJson(req)) as { token?: unknown; code?: unknown };
  let userId: number | null = null;
  if (typeof b.code === "string") userId = ctx.store.useLoginCode(b.code);
  else if (typeof b.token === "string") userId = ctx.store.principalForToken(b.token)?.user.id ?? null;
  if (!userId) {
    ctx.store.logAccess({ method: "POST", route: "session", status: 401 });
    throw new ApiError(401, "unauthenticated", "That token or link is not valid (links work once, for two minutes).", "Run `fontego open` again, or paste a token.");
  }
  const t = ctx.store.createToken(userId, "web session", "person");
  const me = ctx.store.principalForToken(t.token)!;
  ctx.store.logAccess({ userId, tokenId: t.id, method: "POST", route: "session", status: 200 });
  return json({ user: me.user }, 200, { "set-cookie": sessionCookie(req, ctx, t.token, SESSION_DAYS * 86400) });
}

export function createApp(ctx: AppContext) {
  return async function fetch(req: Request, server?: Call["server"]): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "v1") return json(new ApiError(404, "not_found", "The API lives under /v1.").body(), 404);
    if (parts.length === 1) return json(INDEX);
    if (parts[1] === "health") {
      return json({ ok: true, version: VERSION, name: ctx.config.displayName, storage: ctx.repos.kind, identity: ctx.identity.kind });
    }
    if (parts[1] === "session" && parts.length === 2 && (req.method === "POST" || req.method === "DELETE")) {
      try {
        return await sessionRoute(req, ctx);
      } catch (e) {
        if (e instanceof ApiError) return json(e.body(), e.status);
        throw e;
      }
    }

    let me: Principal | null = null;
    let status = 500;
    const workspace = parts[1] === "workspaces" ? parts[2] : undefined;
    try {
      me = await ctx.identity.authenticate(req);
      if (!me) throw new ApiError(401, "unauthenticated", "Missing or invalid token.", "Send Authorization: Bearer <token>. An admin gives you one.");
      // A browser session rides on a cookie, so anything that changes data needs a header other sites can't send.
      if (!bearerToken(req) && cookieToken(req) && !["GET", "HEAD"].includes(req.method) && req.headers.get("x-requested-with") !== "fontego-web") {
        throw new ApiError(403, "csrf", "Missing X-Requested-With: fontego-web on a request made with the browser session.");
      }
      const res = await route({ req, url, me, ctx, server });
      status = res.status;
      return res;
    } catch (e) {
      if (e instanceof ApiError) {
        status = e.status;
        return json(e.body(), e.status);
      }
      console.error(e);
      status = 500;
      return json(new ApiError(500, "internal", "Unexpected server error.").body(), 500);
    } finally {
      const routeName = parts.slice(1, 4).join("/");
      ctx.store.logAccess({ userId: me?.user.id, tokenId: me?.token.id, method: req.method, route: routeName, workspace, status });
    }
  };
}
