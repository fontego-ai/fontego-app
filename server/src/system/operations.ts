// The API describing itself: its index, its health and the commands it declares for the CLI.

import { VERSION } from "../config.ts";
import { apiIndex, commandsManifest } from "../http/manifest.ts";
import { operation, type Operation } from "../http/operation.ts";

const WRITING =
  "A change set holds whole files. Each put/delete/move carries baseHash: the Git blob hash of the version you started " +
  "from (null for a new file). Text changed on both sides is merged; real conflicts return 409 and nothing is written.";

/** `all` gives every operation of the API, these included. */
export function systemOperations(all: () => Operation[]): Operation[] {
  return [
    operation({
      method: "GET",
      path: "/",
      summary: "This index: every endpoint, who may call it, what it takes and its CLI command",
      access: "public",
      log: false,
      cli: { exempt: "the API's own description, for people and agents reading the API" },
      handler: ({ ctx }) => ({
        name: ctx.settings.displayName(),
        software: "fontego",
        version: VERSION,
        auth: "Authorization: Bearer <token>",
        commands: "GET /v1/commands describes the CLI commands; `fontego help` shows them.",
        endpoints: apiIndex(all()),
        writing: WRITING,
      }),
    }),

    operation({
      method: "GET",
      path: "/health",
      summary: "Whether the server is up, and its version",
      access: "public",
      log: false,
      cli: { exempt: "for monitoring and load balancers" },
      handler: ({ ctx }) => ({ ok: true, version: VERSION, name: ctx.settings.displayName(), storage: ctx.repos.kind, identity: ctx.identity.kind }),
    }),

    operation({
      method: "GET",
      path: "/commands",
      summary: "The CLI commands this server declares; every answer carries their version in the fontego-commands header",
      access: "public",
      log: false,
      cli: { builtins: ["help"] },
      mcp: { exempt: "the CLI's own commands; an MCP client gets tools/list" },
      handler: () => commandsManifest(all()),
    }),
  ];
}
