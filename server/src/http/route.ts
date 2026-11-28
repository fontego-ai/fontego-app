// A route is a declaration: method and path, who may call it, what it takes, which CLI command uses it, and a short
// handler. The router (router.ts) does what every route needs: authentication, access, validation, errors and the
// access log. Paths are relative to /v1 and use {name} for a parameter and {+name} for one that spans several
// segments (a file path).

import type { CommandDecl, Role, z } from "@fontego/core";
import type { Context } from "../context.ts";
import type { Principal } from "../identity.ts";
import type { WorkspaceRow } from "../workspaces/workspaces.ts";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Who may call a route. `{ workspace: role }` needs a {workspace} in the path and at least that role in it. */
export type Access = "public" | "user" | "serverAdmin" | { workspace: Role };

/**
 * How the CLI reaches a route, because anything the web app can do the CLI can do too:
 * - `command`: a command declared here, which every CLI learns from GET /v1/commands;
 * - `builtins`: commands written in the CLI itself that call this route (sync, watch...);
 * - `exempt`: no command, and why (proving who you are stays in the browser).
 */
export type CliBinding = { command: CommandDecl } | { builtins: string[] } | { exempt: string };

type ParamNames<P extends string> = P extends `${string}{${infer Name}}${infer Rest}`
  ? (Name extends `+${infer N}` ? N : Name) | ParamNames<Rest>
  : never;

type Parsed<S> = S extends z.ZodType ? z.output<S> : undefined;

export interface ServerHandle {
  timeout?: (req: Request, seconds: number) => void;
  requestIP?: (req: Request) => { address: string } | null;
}

export interface Call<P extends string, Q, B, A extends Access> {
  req: Request;
  url: URL;
  ctx: Context;
  me: A extends "public" ? Principal | null : Principal;
  params: Record<ParamNames<P>, string>;
  query: Parsed<Q>;
  body: Parsed<B>;
  /** The workspace in the path and the caller's role in it, for routes with `{ workspace: role }` access */
  workspace: A extends { workspace: Role } ? { row: WorkspaceRow; role: Role } : undefined;
  /** Lets a long-lived answer (an event stream) lift the idle timeout */
  server?: ServerHandle;
  /** The agent the client says it runs under ("claude-code"), from the fontego-agent header. For the log, not trust. */
  agent: string | null;
  /** A public route can say who the caller turned out to be, for the access log */
  logAs: { userId?: number; by?: { type: "session" | "token"; id: number } };
}

export interface RouteDef<P extends string, Q extends z.ZodType | undefined, B extends z.ZodType | undefined, A extends Access> {
  method: Method;
  path: P;
  summary: string;
  access: A;
  query?: Q;
  body?: B;
  /** Status of a successful answer when the handler returns data (default 200) */
  status?: number;
  /** false keeps the route out of the access log (health checks, the index) */
  log?: boolean;
  cli: CliBinding;
  /** Returns a Response, or data to send as JSON */
  handler: (call: Call<P, Q, B, A>) => unknown;
}

export type Route = RouteDef<string, z.ZodType | undefined, z.ZodType | undefined, Access>;

/** Declares a route; the types of its handler come from its path, schemas and access. */
export function route<
  const P extends string,
  Q extends z.ZodType | undefined = undefined,
  B extends z.ZodType | undefined = undefined,
  const A extends Access = Access,
>(def: RouteDef<P, Q, B, A>): Route {
  return def as unknown as Route;
}
