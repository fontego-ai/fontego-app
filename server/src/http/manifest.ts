// What the operations say about themselves: the CLI commands (GET /v1/commands) and the API index (GET /v1). Both come
// from the declarations, so they can't fall behind the code.

import { z, type CommandSpec, type CommandsManifest } from "@fontego/core";
import { createHash } from "node:crypto";
import type { Access, Operation } from "./operation.ts";

const manifests = new WeakMap<Operation[], CommandsManifest>();

export function commandsManifest(operations: Operation[]): CommandsManifest {
  const cached = manifests.get(operations);
  if (cached) return cached;
  const commands: CommandSpec[] = [];
  const builtins = new Set<string>();
  for (const r of operations) {
    if ("command" in r.cli) commands.push({ ...r.cli.command, request: { method: r.method, path: apiPath(r) } });
    if ("builtins" in r.cli) for (const b of r.cli.builtins) builtins.add(b);
  }
  const body = { commands, builtins: [...builtins].sort() };
  const version = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
  const manifest = { version, ...body };
  manifests.set(operations, manifest);
  return manifest;
}

export const apiPath = (r: Operation) => `/v1${r.path === "/" ? "" : r.path}`;

export function describeAccess(a: Access): string {
  if (a === "public") return "anyone";
  if (a === "user") return "anyone signed in, or a token (within its scope)";
  if (a === "session") return "anyone signed in (a browser or a CLI), not a token";
  if (a === "serverAdmin") return "server admins";
  return `${a.workspace}s of the workspace`;
}

function jsonSchema(schema: z.ZodType | undefined): unknown {
  return schema ? z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) : undefined;
}

export function apiIndex(operations: Operation[]) {
  return operations.map((r) => ({
    method: r.method,
    path: apiPath(r),
    summary: r.summary,
    access: describeAccess(r.access),
    cli: "command" in r.cli ? `fontego ${r.cli.command.name}` : "builtins" in r.cli ? r.cli.builtins.map((b) => `fontego ${b}`) : null,
    ...(r.query ? { query: jsonSchema(r.query) } : {}),
    ...(r.body ? { body: jsonSchema(r.body) } : {}),
  }));
}
