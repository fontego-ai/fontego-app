// Builds the server from a config: storage, identity, database and the HTTP app.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createApp, type AppContext } from "./api.ts";
import { WriteQueue } from "./changes.ts";
import type { Config } from "./config.ts";
import { Store } from "./db.ts";
import { EventBus } from "./events.ts";
import { LocalIdentity } from "./identity.ts";
import { GitDiskStore } from "./storage/git-disk.ts";
import { createWeb } from "./web.ts";

export function buildContext(config: Config): AppContext {
  mkdirSync(config.dataDir, { recursive: true });
  const store = new Store(join(config.dataDir, "gate.db"));
  return {
    config,
    store,
    repos: new GitDiskStore(join(config.dataDir, "repos")),
    identity: new LocalIdentity(store),
    bus: new EventBus(),
    queue: new WriteQueue(),
  };
}

export function startServer(ctx: AppContext) {
  const app = createApp(ctx);
  const web = createWeb(ctx.config);
  return Bun.serve({
    hostname: ctx.config.host,
    port: ctx.config.port,
    maxRequestBodySize: Math.max(ctx.config.policy.maxFileBytes * 2, 64 * 1024 * 1024),
    idleTimeout: 120,
    fetch: (req, server) => {
      const path = new URL(req.url).pathname;
      return path === "/v1" || path.startsWith("/v1/") ? app(req, server) : web(req);
    },
  });
}
