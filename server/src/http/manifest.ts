// What the routes say about themselves: the CLI commands (GET /v1/commands) and the API index (GET /v1). Both come
// from the route declarations, so they can't fall behind the code.

import { z, type CommandSpec, type CommandsManifest } from "@fontego/core";
import { createHash } from "node:crypto";
import type { Access, Route } from "./route.ts";

const manifests = new WeakMap<Route[], CommandsManifest>();

export function commandsManifest(routes: Route[]): CommandsManifest {
  const cached = manifests.get(routes);
  if (cached) return cached;
  const commands: CommandSpec[] = [];
  const builtins = new Set<string>();
  for (const r of routes) {
    if ("command" in r.cli) commands.push({ ...r.cli.command, request: { method: r.method, path: apiPath(r) } });
    if ("builtins" in r.cli) for (const b of r.cli.builtins) builtins.add(b);
  }
  const body = { commands, builtins: [...builtins].sort() };
  const version = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
  const manifest = { version, ...body };
  manifests.set(routes, manifest);
  return manifest;
}

export const apiPath = (r: Route) => `/v1${r.path === "/" ? "" : r.path}`;

export function describeAccess(a: Access): string {
  if (a === "public") return "anyone";
  if (a === "user") return "anyone signed in";
  if (a === "serverAdmin") return "server admins";
  return `${a.workspace}s of the workspace`;
}

function jsonSchema(schema: z.ZodType | undefined): unknown {
  return schema ? z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) : undefined;
}

export function apiIndex(routes: Route[]) {
  return routes.map((r) => ({
    method: r.method,
    path: apiPath(r),
    summary: r.summary,
    access: describeAccess(r.access),
    cli: "command" in r.cli ? `fontego ${r.cli.command.name}` : "builtins" in r.cli ? r.cli.builtins.map((b) => `fontego ${b}`) : null,
    ...(r.query ? { query: jsonSchema(r.query) } : {}),
    ...(r.body ? { body: jsonSchema(r.body) } : {}),
  }));
}
