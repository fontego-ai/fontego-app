// Builds the server from a config: the database, storage, identity and the HTTP app.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Tokens } from "./accounts/tokens.ts";
import { Users } from "./accounts/users.ts";
import { Audit } from "./audit/audit.ts";
import type { Config } from "./config.ts";
import type { Context } from "./context.ts";
import { openDatabase } from "./db/database.ts";
import { WriteQueue } from "./files/changes.ts";
import { EventBus } from "./files/events.ts";
import { createApi } from "./http/router.ts";
import { LocalIdentity } from "./identity.ts";
import { ROUTES } from "./routes.ts";
import { LoginCodes } from "./sessions/login-codes.ts";
import { GitDiskStore } from "./storage/git-disk.ts";
import { createWeb } from "./web.ts";
import { Workspaces } from "./workspaces/workspaces.ts";

export function buildContext(config: Config): Context {
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDatabase(join(config.dataDir, "gate.db"));
  const tokens = new Tokens(db);
  return {
    config,
    db,
    users: new Users(db),
    tokens,
    loginCodes: new LoginCodes(db),
    workspaces: new Workspaces(db),
    audit: new Audit(db),
    repos: new GitDiskStore(join(config.dataDir, "repos")),
    identity: new LocalIdentity(tokens),
    bus: new EventBus(),
    queue: new WriteQueue(),
  };
}

export function startServer(ctx: Context) {
  const api = createApi(ctx, ROUTES);
  const web = createWeb(ctx.config);
  return Bun.serve({
    hostname: ctx.config.host,
    port: ctx.config.port,
    maxRequestBodySize: Math.max(ctx.config.policy.maxFileBytes * 2, 64 * 1024 * 1024),
    idleTimeout: 120,
    fetch: (req, server) => {
      const path = new URL(req.url).pathname;
      return path === "/v1" || path.startsWith("/v1/") ? api(req, server) : web(req);
    },
  });
}
