// An operation is a declaration: its route (method and path), who may call it, what it takes, which CLI command uses
// it, and a short handler. The router (router.ts) does what every operation needs: authentication, access,
// validation, errors and the access log. Paths are relative to /v1 and use {name} for a parameter and {+name} for one
// that spans several segments (a file path). One operation gives both the API route and the CLI command (and, later,
// a tool of the MCP, mcp/tools.ts): "operation" is the project owner's word for it (2026-11-16).

import type { CommandDecl, Role, z } from "@fontego/core";
import type { Context } from "../context.ts";
import type { Principal } from "../identity.ts";
import type { WorkspaceRow } from "../workspaces/workspaces.ts";
import type { Reply } from "./respond.ts";

/**
 * A workspace and what a caller may do in it: `role`, what this credential may do (a token or a connected app is held
 * to editor at most, and to reader if it only reads); `person`, the role of its person, the same for a session.
 */
export interface WorkspaceAccess {
  row: WorkspaceRow;
  role: Role;
  person: Role;
}

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Who may call an operation:
 * - `public`: anyone;
 * - `user`: someone signed in, or one of their tokens (what it shows is narrowed to the token's scope);
 * - `session`: someone signed in (a browser or a CLI), never a token: their own account, opening the web app;
 * - `serverAdmin`: a server admin, signed in (a token never acts as one);
 * - `{ workspace: role }`: needs a {workspace} in the path and at least that role in it, which for a token is its
 *   person's role up to what the token may do (workspaces.ts, reach).
 */
export type Access = "public" | "user" | "session" | "serverAdmin" | { workspace: Role };

/**
 * How the CLI reaches an operation, because anything the web app can do the CLI can do too:
 * - `command`: a command declared here, which every CLI learns from GET /v1/commands;
 * - `builtins`: commands written in the CLI itself that call it (sync, watch...);
 * - `exempt`: no command, and why (proving who you are stays in the browser).
 */
export type CliBinding = { command: CommandDecl } | { builtins: string[] } | { exempt: string };

/**
 * What an operation is for the MCP (mcp/tools.ts). An operation with a declared command is a tool, made from that
 * command, unless it says otherwise:
 * - `exempt`: no tool, and why (it works with a folder of the machine, or a stream, or proving who you are);
 * - `description`: a description of its own instead of the command's summary;
 * - `destructive`: whether it may change or remove what is there, when its method says otherwise (a POST that moves a
 *   file does; a DELETE that only unpins doesn't). By its method: POST only adds; PUT, PATCH and DELETE may change.
 * - `less`: another way to ask for less, which the notice of a cut answer offers after the fields that narrow it
 *   ("files: true, for only the files...").
 * One without a command has no tool, and says why: with `exempt` here, or with the CLI's own exemption.
 */
export type McpBinding = { exempt: string } | { description?: string; destructive?: boolean; less?: string };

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
  /** The workspace in the path and the caller's role in it, for operations with `{ workspace: role }` access */
  workspace: A extends { workspace: Role } ? WorkspaceAccess : undefined;
  /** Lets a long-lived answer (an event stream) lift the idle timeout */
  server?: ServerHandle;
  /** The agent the client says it runs under ("claude-code"), from the fontego-agent header. For the log, not trust. */
  agent: string | null;
  /** The client the call came through, for the log and the commits: "fontego" (the CLI), "web", "mcp" or "api" */
  client: string;
  /**
   * What the access log notes beyond the call: who the caller turned out to be, for a public operation; and what any
   * operation acted on, when the route alone doesn't say it ("token 12")
   */
  logAs: LogAs;
}

/** What an operation adds to its row of the access log (Call.logAs). */
export interface LogAs {
  userId?: number;
  by?: { type: "session" | "token" | "app"; id: number };
  target?: string;
}

/** The type of the data an operation answers with, as `core` declares it: `answers: answer<SyncResponse>()`. */
export interface Answer<R> {
  readonly answer?: (data: R) => R;
}

export const answer = <R>(): Answer<R> => ({});

/**
 * What a handler may return. With a declared answer: exactly that data, or `reply(data, status)` to choose the
 * status, and never a Response of its own. Without one (file bytes, the event stream, and operations not tied to a
 * type yet): anything, a Response too.
 */
export type HandlerResult<R> = unknown extends R ? unknown : R | Reply<R> | Promise<R | Reply<R>>;

export interface OperationDef<P extends string, Q extends z.ZodType | undefined, B extends z.ZodType | undefined, A extends Access, R = unknown> {
  method: Method;
  path: P;
  summary: string;
  access: A;
  query?: Q;
  body?: B;
  /**
   * Whether its body may carry whole files (a change set, one file, a photo): then up to `filesBodyBytes`, and one
   * that big waits for a turn (the router's `bigBodies`); any other body holds at most `BODY_BYTES` (respond.ts).
   */
  carriesFiles?: boolean;
  /** Status of a successful answer when the handler returns data (default 200) */
  status?: number;
  /** false keeps the operation out of the access log (health checks, the index) */
  log?: boolean;
  cli: CliBinding;
  /** Whether it is a tool of the MCP, and how (McpBinding); by default, its command makes one */
  mcp?: McpBinding;
  /**
   * The type of the data it answers with, from core. It is declared, not taken from what the handler returns, so
   * renaming a field of the answer breaks the type check here instead of every client.
   */
  answers?: Answer<R>;
  /** Returns data to send as JSON (or, without `answers`, a Response) */
  handler: (call: Call<P, Q, B, A>) => HandlerResult<NoInfer<R>>;
}

export type Operation = OperationDef<string, z.ZodType | undefined, z.ZodType | undefined, Access>;

/** Declares an operation; the types of its handler come from its path, schemas, access and declared answer. */
export function operation<
  const P extends string,
  Q extends z.ZodType | undefined = undefined,
  B extends z.ZodType | undefined = undefined,
  const A extends Access = Access,
  R = unknown,
>(def: OperationDef<P, Q, B, A, R>): Operation {
  return def as unknown as Operation;
}
