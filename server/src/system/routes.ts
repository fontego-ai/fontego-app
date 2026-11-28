// The API describing itself: its index, its health and the commands it declares for the CLI.

import { VERSION } from "../config.ts";
import { apiIndex, commandsManifest } from "../http/manifest.ts";
import { route, type Route } from "../http/route.ts";

const WRITING =
  "A change set holds whole files. Each put/delete/move carries baseHash: the Git blob hash of the version you started " +
  "from (null for a new file). Text changed on both sides is merged; real conflicts return 409 and nothing is written.";

/** `all` gives every route of the API, these included. */
export function systemRoutes(all: () => Route[]): Route[] {
  return [
    route({
      method: "GET",
      path: "/",
      summary: "This index: every endpoint, who may call it, what it takes and its CLI command",
      access: "public",
      log: false,
      cli: { exempt: "the API's own description, for people and agents reading the API" },
      handler: ({ ctx }) => ({
        name: ctx.config.displayName,
        software: "fontego",
        version: VERSION,
        auth: "Authorization: Bearer <token>",
        commands: "GET /v1/commands describes the CLI commands; `fontego help` shows them.",
        endpoints: apiIndex(all()),
        writing: WRITING,
      }),
    }),

    route({
      method: "GET",
      path: "/health",
      summary: "Whether the server is up, and its version",
      access: "public",
      log: false,
      cli: { exempt: "for monitoring and load balancers" },
      handler: ({ ctx }) => ({ ok: true, version: VERSION, name: ctx.config.displayName, storage: ctx.repos.kind, identity: ctx.identity.kind }),
    }),

    route({
      method: "GET",
      path: "/commands",
      summary: "The CLI commands this server declares; every answer carries their version in the fontego-commands header",
      access: "public",
      log: false,
      cli: { builtins: ["help"] },
      handler: () => commandsManifest(all()),
    }),
  ];
}
