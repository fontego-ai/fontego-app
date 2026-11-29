// The router: finds the operation for a request and does what every operation needs, in this order — authentication, the
// browser-session check, access, validation — then runs the handler and turns errors into JSON. Every call ends up
// in the access log (unless the operation opts out), and every answer carries the version of the CLI commands.

import { COMMANDS_HEADER, roleAtLeast, TOKEN_EXPIRES_HEADER, type Role, type z } from "@fontego/core";
import type { Context } from "../context.ts";
import { ApiError, badRequest, forbidden, notFound } from "../errors.ts";
import { AttemptLimiter } from "../accounts/limiter.ts";
import { bearerToken, cookieToken, type Principal } from "../identity.ts";
import { addressKey, clientIp } from "./client-ip.ts";
import { noWorkspace } from "../workspaces/workspaces.ts";
import { commandsManifest } from "./manifest.ts";
import { API_HEADERS, BODY_BYTES, filesBodyBytes, json, readJson, Reply } from "./respond.ts";
import { WorkGate } from "../work-gate.ts";
import type { LogAs, Operation, ServerHandle, WorkspaceAccess } from "./operation.ts";

type Segment = { literal: string } | { param: string; rest: boolean };

interface Compiled {
  op: Operation;
  segments: Segment[];
}

function compile(op: Operation): Compiled {
  const segments = op.path
    .split("/")
    .filter(Boolean)
    .map((s): Segment => {
      const m = /^\{(\+?)([A-Za-z0-9_]+)\}$/.exec(s);
      return m ? { param: m[2]!, rest: m[1] === "+" } : { literal: s };
    });
  return { op, segments };
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw badRequest("invalid_path", "The URL has a badly encoded part.");
  }
}

function match(c: Compiled, parts: string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (let i = 0; i < c.segments.length; i++) {
    const s = c.segments[i]!;
    const part = parts[i];
    if (part === undefined) return null;
    if ("literal" in s) {
      if (part !== s.literal) return null;
    } else if (s.rest) {
      params[s.param] = parts.slice(i).map(decode).join("/");
      return params;
    } else params[s.param] = decode(part);
  }
  return parts.length === c.segments.length ? params : null;
}

/** How to sign in as yourself on this server, for what a token can't do. */
const signInHint = (ctx: Context) => `Sign in as yourself: fontego login ${ctx.config.publicUrl.replace(/\/+$/, "")} (or use the web app).`;

/** What a credential with a scope is called in a message: "A token", "A connected app" */
const scopedName = (me: Principal) => (me.credential.type === "app" ? "A connected app" : "A token");

/**
 * A token or a connected app asked for something only a signed-in person does. Not a 401: the credential works, and
 * the person may well be allowed; it is this credential that can't.
 */
export const tokenNotAllowed = (ctx: Context, me: Principal, what: string) => new ApiError(403, "token_not_allowed", `${scopedName(me)} can't ${what}.`, signInHint(ctx));

/**
 * Resolves the workspace and what the caller may do in it (Workspaces.roleIn: the person's role, and for a token its
 * scope and its ceiling). Whoever it doesn't reach gets 404, so a workspace's existence doesn't leak: not a member, or
 * a token out of its scope. Also for operations that take a workspace as an option (in the query) rather than in
 * their path.
 */
export function workspaceAccess(ctx: Context, me: Principal, slug: string, needed: Role): WorkspaceAccess {
  const row = ctx.workspaces.get(slug);
  const found = row ? ctx.workspaces.roleIn(me, row) : null;
  if (!row || !found) throw noWorkspace(slug);
  if (!roleAtLeast(found.role, needed)) {
    if (!roleAtLeast(found.person, needed)) {
      throw forbidden(`You are ${found.person} in "${slug}"; this needs ${needed}.`, `Ask an admin of "${slug}" to make you ${needed}.`);
    }
    // The person could; this credential can't.
    const app = me.credential.type === "app";
    if (needed === "editor") {
      throw new ApiError(
        403,
        "token_scope",
        `This ${app ? "connected app" : "token"} can only read in "${slug}".`,
        app
          ? "Its person can connect it again and let it write: disconnect it in Your account (fontego account apps disconnect ID) and add it again."
          : `Make one that can also write: fontego account tokens create NAME --workspaces ${slug} --write`,
      );
    }
    throw tokenNotAllowed(ctx, me, `manage a workspace ("${slug}"): it only reads and writes files`);
  }
  return { row, role: found.role, person: found.person };
}

/** What a change to an archived workspace gets: it can be read, not changed. */
export const archivedError = (slug: string) =>
  new ApiError(409, "archived", `Workspace "${slug}" is archived: it can be read, not changed.`, `A server admin can bring it back: \`fontego admin workspaces unarchive ${slug}\`.`);

/** The agent a client says it runs under: a short label, or nothing. */
export function agentOf(req: Request): string | null {
  const v = req.headers.get("fontego-agent")?.trim().toLowerCase() ?? "";
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(v) ? v : null;
}

/** "reading, editing or working" */
const orList = (values: string[]) => (values.length < 2 ? values.join("") : `${values.slice(0, -1).join(", ")} or ${values.at(-1)}`);

/**
 * The argument or option of the operation's declared command that fills a field of the request (`body.activity` →
 * --doing), or the field it is inside of (`body.edits.0.old` → --edits).
 */
function commandPart(op: Operation, target: string): { command: string; part: string } | null {
  if (!("command" in op.cli)) return null;
  const c = op.cli.command;
  const [where, field] = target.split(".");
  for (const t of [target, `${where}.${field}`]) {
    const flag = c.flags?.find((f) => f.to === t);
    if (flag) return { command: c.name, part: `--${flag.name}` };
    const arg = c.args?.find((a) => a.to === t);
    if (arg) return { command: c.name, part: arg.name };
  }
  return null;
}

/**
 * Checks a query or a body against its schema. What is wrong says what to do: when the field comes from an argument
 * or an option of the operation's command, in the command's words, and when it takes one of a list, which.
 */
function validate(op: Operation, schema: z.ZodType, value: unknown, code: string, where: "query" | "body"): unknown {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const issues = r.error.issues.map((i: z.core.$ZodIssue) => ({ path: i.path.join("."), message: i.message }));
  const first = issues[0]!;
  const raw = r.error.issues[0]!;
  const values = raw.code === "invalid_value" && raw.values.length ? raw.values.map(String) : null;
  const cli = first.path ? commandPart(op, `${where}.${first.path}`) : null;
  const hint = cli
    ? values
      ? `${cli.part} takes ${orList(values)} (fontego help ${cli.command}).`
      : `fontego help ${cli.command} says what ${cli.part} takes.`
    : values
      ? `${first.path || where} takes ${orList(values)}. GET /v1 shows what each endpoint takes.`
      : "GET /v1 shows what each endpoint takes.";
  throw badRequest(code, `${first.path ? `${where} ${first.path}` : where}: ${first.message}.`, hint, { issues });
}

/**
 * How much someone without a credential may ask, per address: plenty for signing in, a CLI waiting for its device
 * code or a page loading, and a ceiling for anyone hammering the server, whose calls past it are not even logged.
 */
export const ANONYMOUS_CALLS = { max: 600, windowMs: 10 * 60_000 };

/**
 * Bodies bigger than BODY_BYTES (change sets, files, photos, from people signed in and allowed) read and handled at
 * once, and how many more may wait: each can take a few hundred MB while it is parsed, written and answered.
 */
export const BIG_BODIES = { concurrency: 2, queue: 16 };

/**
 * Which client a call comes from, for the access log and the commits: the CLI says so in its user agent, the web app
 * rides on its cookie, and anything else is the API. The MCP passes its own (Api.as).
 */
export function clientOf(req: Request): string {
  if ((req.headers.get("user-agent") ?? "").startsWith("fontego-cli/")) return "fontego";
  return !bearerToken(req) && cookieToken(req) ? "web" : "api";
}

/** Someone another door of this server already authenticated (the MCP, at /mcp), and the client they came through. */
export interface Caller {
  me: Principal;
  client: string;
  agent: string | null;
  /**
   * The outer request's server, so a long operation (an import) can lift the idle timeout of the request that is
   * really open, and the caller's address is that request's.
   */
  server?: ServerHandle;
}

export interface Api {
  (req: Request, server?: ServerHandle): Promise<Response>;
  /**
   * The same call, for someone already authenticated: the same access, validation, errors and log, with their client
   * and agent. Only the server's own code reaches it (the MCP runs each tool through it), never a request: nothing in
   * one can say who it is but its credential.
   */
  as(req: Request, caller: Caller): Promise<Response>;
  /**
   * A call without a credential at another door (/mcp) counts in the same budget per address: how long it must wait
   * first (milliseconds), or 0 to go on.
   */
  anonymousWait(req: Request, server?: ServerHandle): number;
}

export function createApi(ctx: Context, operations: Operation[]): Api {
  const compiled = operations.map(compile);
  const version = commandsManifest(operations).version;
  const anonymous = new AttemptLimiter(ANONYMOUS_CALLS.max, ANONYMOUS_CALLS.windowMs);
  const bigBodies = new WorkGate(BIG_BODIES.concurrency, BIG_BODIES.queue, "Too many large uploads at once. Try again in a moment.");

  const anonymousWait = (req: Request, server?: ServerHandle): number => {
    const key = addressKey(clientIp(req, server, ctx.config.clientIpHeader) ?? "unknown");
    const wait = anonymous.wait(key);
    if (wait === 0) anonymous.fail(key);
    return wait;
  };

  async function handle(req: Request, server: ServerHandle | undefined, caller: Caller | null): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const rest = parts.slice(1); // drop "v1"
    let found: { op: Operation; params: Record<string, string> } | null = null;
    let me: Principal | null = caller?.me ?? null;
    const logAs: LogAs = {};
    let status = 500;
    let log = true;
    const agent = caller ? caller.agent : agentOf(req);
    const client = caller ? caller.client : clientOf(req);
    // Whoever the credential that came says, if it works. One that doesn't (made up, ended, revoked) is no one: its
    // calls count in the budget for anonymous callers, or anybody could skip the budget with any header.
    let identified: Principal | null = null;
    let notAuthenticated: ApiError | null = null;
    if (!caller && (bearerToken(req) || cookieToken(req))) {
      try {
        identified = await ctx.identity.authenticate(req);
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        notAuthenticated = e;
      }
    }
    const anonymousCall = !caller && !identified;
    try {
      if (anonymousCall) {
        const wait = anonymousWait(req, server);
        if (wait > 0) {
          log = false;
          throw new ApiError(429, "too_many_requests", `Too many requests from this address. Try again in ${Math.ceil(wait / 1000)} seconds.`);
        }
      }
      if (parts[0] !== "v1") throw notFound("The API lives under /v1.");
      const allowed = new Set<string>();
      for (const c of compiled) {
        const params = match(c, rest);
        if (!params) continue;
        if (c.op.method === req.method) {
          found = { op: c.op, params };
          break;
        }
        allowed.add(c.op.method);
      }
      if (!found) {
        if (allowed.size) {
          throw new ApiError(405, "method_not_allowed", `${req.method} doesn't work on ${url.pathname}.`, `Use ${[...allowed].join(" or ")}.`);
        }
        throw notFound(`No route ${req.method} ${url.pathname}.`, "GET /v1 lists every endpoint.");
      }
      const { op: r, params } = found;

      if (r.access !== "public") {
        if (!caller) {
          if (notAuthenticated) throw notAuthenticated;
          me = identified;
        }
        if (!me) {
          throw new ApiError(
            401,
            "unauthenticated",
            "Not signed in, or the session or token is no longer valid.",
            `Sign in: fontego login ${ctx.config.publicUrl.replace(/\/+$/, "")}. For CI and scripts, make a token in Your account (fontego account tokens create) and send Authorization: Bearer <token>.`,
          );
        }
        // A browser session rides on a cookie, so anything that changes data needs a header other sites can't send.
        if (!bearerToken(req) && cookieToken(req) && !["GET", "HEAD"].includes(req.method) && req.headers.get("x-requested-with") !== "fontego-web") {
          throw new ApiError(403, "csrf", "Missing X-Requested-With: fontego-web on a request made with the browser session.");
        }
        // A token or a connected app works inside workspaces, and nothing else: never the account, never the server
        if (me.scope) {
          if (r.access === "serverAdmin") throw tokenNotAllowed(ctx, me, `administer the server, even a server admin's`);
          if (r.access === "session") throw tokenNotAllowed(ctx, me, "do this: it only reads and writes in workspaces");
        }
        if (r.access === "serverAdmin" && !me.user.isAdmin) throw forbidden("Only a server admin can do this.");
      }
      const workspace = typeof r.access === "object" ? workspaceAccess(ctx, me!, params.workspace!, r.access.workspace) : undefined;
      // An archived workspace is read-only: its files, its description and its members stay as they were.
      if (workspace?.row.archived && !["GET", "HEAD"].includes(r.method)) throw archivedError(workspace.row.slug);
      const query = r.query ? validate(r, r.query, Object.fromEntries(url.searchParams), "invalid_query", "query") : undefined;
      // A body that may be big is read only once its caller is known and allowed, and waits for its turn: parsed, it
      // takes several times its size in memory
      const declared = Number(req.headers.get("content-length") ?? NaN);
      const big = !!r.body && r.carriesFiles === true && !(declared <= BODY_BYTES);
      const limit = r.carriesFiles ? filesBodyBytes(ctx.config.policy.maxFileBytes) : BODY_BYTES;
      const run = async () => {
        const body = r.body ? validate(r, r.body, await readJson(req, limit), "invalid_body", "body") : undefined;
        return await r.handler({ req, url, ctx, me, params, query, body, workspace, server, agent, client, logAs } as never);
      };
      const out = big ? await bigBodies.run(run) : await run();
      const res = out instanceof Response ? out : out instanceof Reply ? json(out.data, out.status, out.headers) : json(out, r.status ?? 200);
      res.headers.set(COMMANDS_HEADER, version);
      for (const [k, v] of Object.entries(API_HEADERS)) res.headers.set(k, v);
      if (me?.credential.type === "token") res.headers.set(TOKEN_EXPIRES_HEADER, me.credential.expiresAt);
      status = res.status;
      return res;
    } catch (e) {
      if (e instanceof ApiError) {
        status = e.status;
        const headers: Record<string, string> = { [COMMANDS_HEADER]: version, ...API_HEADERS };
        if (me?.credential.type === "token") headers[TOKEN_EXPIRES_HEADER] = me.credential.expiresAt;
        return json(e.body(), e.status, headers);
      }
      console.error(e);
      status = 500;
      return json(new ApiError(500, "internal", "Unexpected server error.").body(), 500, { [COMMANDS_HEADER]: version, ...API_HEADERS });
    } finally {
      // Nobody's calls to routes that don't exist aren't worth a row each: anyone could fill the disk with them.
      if (!found && anonymousCall) log = false;
      if (log && found?.op.log !== false) {
        ctx.audit.logAccess({
          userId: me?.user.id ?? logAs.userId,
          by: me?.credential ?? logAs.by,
          agent,
          client,
          target: logAs.target,
          method: req.method,
          route: found ? found.op.path.replace(/^\//, "") || "/" : rest.slice(0, 3).join("/"),
          workspace: found?.params.workspace ?? (rest[0] === "workspaces" ? rest[1] : undefined),
          status,
        });
      }
    }
  }

  return Object.assign((req: Request, server?: ServerHandle) => handle(req, server, null), {
    as: (req: Request, caller: Caller) => handle(req, caller.server, caller),
    anonymousWait,
  });
}
