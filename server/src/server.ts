// Builds the server from a config: the database, storage, identity and the HTTP app.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Accounts } from "./accounts/accounts.ts";
import { HistoryIndex } from "./activity/history.ts";
import { Links } from "./accounts/links.ts";
import { People } from "./accounts/people.ts";
import { Photos } from "./accounts/photos.ts";
import { TokenNotices } from "./accounts/token-notices.ts";
import { Tokens } from "./accounts/tokens.ts";
import { Users } from "./accounts/users.ts";
import { Audit } from "./audit/audit.ts";
import type { Config } from "./config.ts";
import type { Context } from "./context.ts";
import { openDatabase } from "./db/database.ts";
import { WriteQueue } from "./files/changes.ts";
import { LastChanges } from "./files/last-change.ts";
import { recoverAllChanges } from "./files/write.ts";
import { createApi } from "./http/router.ts";
import { LocalIdentity } from "./identity.ts";
import { createLive } from "./live/live.ts";
import { Mailer } from "./mail/mailer.ts";
import { createMcp } from "./mcp/endpoint.ts";
import { MCP_PATH } from "./mcp/resource.ts";
import { Outbox } from "./mail/outbox.ts";
import type { TransportFactory } from "./mail/transport.ts";
import { OPERATIONS } from "./operations.ts";
import { PreferenceStore } from "./preferences/preferences.ts";
import { LoginCodes } from "./sessions/login-codes.ts";
import { OAuth } from "./sessions/oauth.ts";
import { Sessions } from "./sessions/sessions.ts";
import { Settings } from "./settings/settings.ts";
import { GitDiskStore } from "./storage/git-disk.ts";
import { createWeb } from "./web.ts";
import { FolderDescriptions } from "./workspaces/folders.ts";
import { PathRules } from "./workspaces/paths.ts";
import { Workspaces } from "./workspaces/workspaces.ts";

/** `transport` replaces SMTP, for tests. */
export function buildContext(config: Config, opts: { transport?: TransportFactory } = {}): Context {
  // Only the server's user may enter it: it holds every workspace and the database (doctor checks it).
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const db = openDatabase(join(config.dataDir, "gate.db"));
  const users = new Users(db);
  const photos = new Photos(db);
  const outbox = new Outbox(db);
  const settings = new Settings(db, config.pinned, users);
  const mailer = new Mailer(settings.mail, outbox, opts.transport);
  const policies = settings.policies;
  const sessions = new Sessions(db, policies);
  const workspaces = new Workspaces(db);
  const tokens = new Tokens(db, workspaces);
  const audit = new Audit(db);
  const repos = new GitDiskStore(join(config.dataDir, "repos"));
  const identity = new LocalIdentity(tokens, sessions, (id) => users.byId(id));
  return {
    config,
    settings,
    db,
    users,
    tokens,
    tokenNotices: new TokenNotices(tokens, mailer, settings, config),
    sessions,
    policies,
    oauth: new OAuth(db, sessions),
    accounts: new Accounts(config, settings, users, tokens, sessions, new Links(db), mailer, photos),
    people: new People(db, sessions),
    photos,
    loginCodes: new LoginCodes(db),
    workspaces,
    pathRules: new PathRules(db, settings),
    folders: new FolderDescriptions(db, repos),
    preferences: new PreferenceStore(db, workspaces),
    audit,
    repos,
    history: new HistoryIndex(db, repos, workspaces, audit),
    lastChanges: new LastChanges(repos),
    identity,
    authorization: null,
    live: createLive({ workspaces, users, isOpen: (p) => identity.isOpen(p) }),
    queue: new WriteQueue(),
    mailer,
    outbox,
  };
}

export function startServer(ctx: Context) {
  // If it stopped between a commit and its row in the change log, the row comes back from the commit's ids; then
  // every workspace's commits are brought up to its history, which needs the log to say who wrote each.
  void recoverAllChanges(ctx)
    .then(() => ctx.history.catchUpAll())
    .catch((e) => console.error(`reading the histories at start: ${(e as Error).message}`));
  ctx.tokenNotices.start();
  const api = createApi(ctx, OPERATIONS);
  // The MCP is another client of the same operations, at its own address (mcp/endpoint.ts).
  const mcp = createMcp(ctx, api, OPERATIONS);
  const web = createWeb(() => ctx.settings.displayName());
  return Bun.serve({
    hostname: ctx.config.host,
    port: ctx.config.port,
    maxRequestBodySize: Math.max(ctx.config.policy.maxFileBytes * 2, 64 * 1024 * 1024),
    idleTimeout: 120,
    fetch: (req, server) => {
      const path = new URL(req.url).pathname;
      if (path === "/v1" || path.startsWith("/v1/")) return api(req, server);
      if (path === MCP_PATH) return mcp.fetch(req, server);
      return mcp.wellKnown(req) ?? web(req);
    },
  });
}
