// Builds the server from a config: the database, storage, identity and the HTTP app.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Accounts } from "./accounts/accounts.ts";
import { Links } from "./accounts/links.ts";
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
import { Mailer } from "./mail/mailer.ts";
import { Outbox } from "./mail/outbox.ts";
import { ConfigMailSettings } from "./mail/settings.ts";
import type { TransportFactory } from "./mail/transport.ts";
import { ROUTES } from "./routes.ts";
import { LoginCodes } from "./sessions/login-codes.ts";
import { OAuth } from "./sessions/oauth.ts";
import { ConfigPolicies } from "./sessions/policies.ts";
import { Sessions } from "./sessions/sessions.ts";
import { GitDiskStore } from "./storage/git-disk.ts";
import { createWeb } from "./web.ts";
import { Workspaces } from "./workspaces/workspaces.ts";

/** `transport` replaces SMTP, for tests. */
export function buildContext(config: Config, opts: { transport?: TransportFactory } = {}): Context {
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDatabase(join(config.dataDir, "gate.db"));
  const users = new Users(db);
  const tokens = new Tokens(db);
  const outbox = new Outbox(db);
  const mailer = new Mailer(new ConfigMailSettings(config.smtp), outbox, opts.transport);
  const policies = new ConfigPolicies(config.sessions);
  const sessions = new Sessions(db, policies);
  return {
    config,
    db,
    users,
    tokens,
    sessions,
    policies,
    oauth: new OAuth(db, sessions),
    accounts: new Accounts(config, users, tokens, sessions, new Links(db), mailer),
    loginCodes: new LoginCodes(db),
    workspaces: new Workspaces(db),
    audit: new Audit(db),
    repos: new GitDiskStore(join(config.dataDir, "repos")),
    identity: new LocalIdentity(tokens, sessions, (id) => users.byId(id)),
    bus: new EventBus(),
    queue: new WriteQueue(),
    mailer,
    outbox,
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
