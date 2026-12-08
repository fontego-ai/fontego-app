// Builds the server from a config: the database, storage, identity and the HTTP app.

import { accessSync, chmodSync, constants, mkdirSync, statSync } from "node:fs";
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
import { betaOn, betaOnList } from "./beta.ts";
import type { Config } from "./config.ts";
import type { Context } from "./context.ts";
import { Conversations } from "./conversations/conversations.ts";
import { forgetOldConversations } from "./conversations/retention.ts";
import { openDatabase } from "./db/database.ts";
import { ApiError } from "./errors.ts";
import { WriteQueue } from "./files/changes.ts";
import { LastChanges } from "./files/last-change.ts";
import { createExtensionFiles, isExtensionPath } from "./extensions/files.ts";
import { recoverAllChanges } from "./files/write.ts";
import { filesBodyBytes } from "./http/respond.ts";
import { createApi } from "./http/router.ts";
import { LocalIdentity } from "./identity.ts";
import { createLive } from "./live/live.ts";
import { Mailer } from "./mail/mailer.ts";
import { createMcp } from "./mcp/endpoint.ts";
import { MCP_PATH, mcpResource } from "./mcp/resource.ts";
import { Outbox } from "./mail/outbox.ts";
import type { TransportFactory } from "./mail/transport.ts";
import { Apps } from "./oauth/apps.ts";
import { ClientDirectory } from "./oauth/clients.ts";
import { Codes } from "./oauth/codes.ts";
import { fetchClientDocument, type DocumentFetcher } from "./oauth/fetch-client.ts";
import { authorizationOf, issuerOf, oauthWellKnown } from "./oauth/metadata.ts";
import { OPERATIONS } from "./operations.ts";
import { PreferenceStore } from "./preferences/preferences.ts";
import { LoginCodes } from "./sessions/login-codes.ts";
import { Sessions } from "./sessions/sessions.ts";
import { Settings } from "./settings/settings.ts";
import { RepoUpkeep } from "./storage/upkeep.ts";
import { openStorage } from "./storage/storage.ts";
import { HistoryRemovals } from "./removals/removals.ts";
import { createWeb } from "./web.ts";
import { FolderDescriptions } from "./workspaces/folders.ts";
import { PathRules } from "./workspaces/paths.ts";
import { Workspaces } from "./workspaces/workspaces.ts";

/**
 * Closes the data folder to everyone but the server's user when the server owns it and others may enter it. A folder
 * an app platform mounts there often comes open (Unraid's appdata is 777), and every workspace and the database are in
 * it. Says what it did, for the log; null when there is nothing to do or it can't (another owner, a file system that
 * refuses), which doctor then reports.
 */
export function closeDataDir(dir: string): string | null {
  if (typeof process.getuid !== "function") return null;
  try {
    const st = statSync(dir);
    if (st.uid !== process.getuid() || (st.mode & 0o077) === 0) return null;
    chmodSync(dir, 0o700);
    return `Data folder ${dir}: others could enter it (mode ${(st.mode & 0o777).toString(8)}), now only the server's user can (700).`;
  } catch {
    return null;
  }
}

/**
 * Stops with what to do when the server's user can't write the data folder: a folder a platform mounts there is
 * often root's, and SQLite alone would only say it can't open the database.
 */
function dataDirWritable(dir: string): void {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
  } catch {
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    let whose = "";
    try {
      const st = statSync(dir);
      whose = ` (it belongs to ${st.uid}:${st.gid}, mode ${(st.mode & 0o777).toString(8)})`;
    } catch {}
    throw new ApiError(
      500,
      "data_dir_not_writable",
      `The server's user${uid === undefined ? "" : ` (${uid}:${gid})`} can't write the data folder ${dir}${whose}.`,
      uid === undefined
        ? "Run the server as the user that owns it."
        : `Give it to that user (chown ${uid}:${gid} ${dir}), or run the server as its owner. In a container, the image's user is 1000:1000 (bun).`,
    );
  }
}

/** `transport` replaces SMTP, and `clientDocuments` reading apps' metadata documents from the internet, for tests. */
export function buildContext(config: Config, opts: { transport?: TransportFactory; clientDocuments?: DocumentFetcher } = {}): Context {
  // Only the server's user may enter it: it holds every workspace and the database (doctor checks it).
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  dataDirWritable(config.dataDir);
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
  const repos = openStorage(config, config.dataDir);
  const apps = new Apps(db);
  const codes = new Codes(db, sessions, apps, config);
  const loginCodes = new LoginCodes(db);
  const identity = new LocalIdentity(tokens, sessions, apps, (id) => users.byId(id), () => mcpResource(config));
  return {
    config,
    settings,
    db,
    users,
    tokens,
    tokenNotices: new TokenNotices(tokens, mailer, settings, config),
    sessions,
    policies,
    codes,
    clients: new ClientDirectory(opts.clientDocuments ?? ((url) => fetchClientDocument(url)), () => [issuerOf(config), mcpResource(config)]),
    apps,
    accounts: new Accounts(config, settings, users, tokens, sessions, new Links(db), mailer, photos, apps, codes, loginCodes),
    people: new People(db, sessions),
    photos,
    loginCodes,
    workspaces,
    pathRules: new PathRules(db, settings),
    folders: new FolderDescriptions(db, repos),
    preferences: new PreferenceStore(db, workspaces),
    audit,
    repos,
    upkeep: new RepoUpkeep(repos, () => workspaces.listAll().map((w) => w.slug)),
    history: new HistoryIndex(db, repos, workspaces, audit),
    conversations: new Conversations(db),
    lastChanges: new LastChanges(repos),
    removals: new HistoryRemovals(db, config.dataDir),
    identity,
    // This server is the authorization server of its MCP (oauth/): one for every client, the CLI included
    authorization: authorizationOf(config),
    live: createLive({ workspaces, users, isOpen: (p) => identity.isOpen(p) }),
    queue: new WriteQueue(),
    mailer,
    outbox,
  };
}

export function startServer(ctx: Context) {
  // A history a server admin was rewriting when it stopped is finished, or left as it was, first (its workspace takes
  // no writes until then). If it stopped between a commit and its row in the change log, the row comes back from the
  // commit's ids; then every workspace's commits are brought up to its history, which needs the log to say who wrote each.
  void ctx.removals
    .recover(ctx)
    .catch((e) => console.error(`removals left halfway: ${(e as Error).message}`))
    .then(() => recoverAllChanges(ctx))
    .then(() => ctx.history.catchUpAll())
    .catch((e) => console.error(`reading the histories at start: ${(e as Error).message}`));
  ctx.tokenNotices.start();
  // Every repository a minute from now, and each a while after it is written to (storage/upkeep.ts)
  ctx.upkeep.start();
  // The copies kept to undo a removal from a history, until their date, and a removal left halfway finished
  ctx.removals.start(ctx);
  forgetOldConversations(ctx);
  const api = createApi(ctx, OPERATIONS);
  // The MCP is another client of the same operations, at its own address (mcp/endpoint.ts).
  const mcp = createMcp(ctx, api, OPERATIONS);
  const web = createWeb(() => ctx.settings.displayName(), () => betaOnList(ctx));
  // The files of the extensions installed with the server, for the web app's sandboxed frames (extensions/), while a
  // server admin has them on (they are in beta)
  const extensionFiles = createExtensionFiles(ctx.config, () => betaOn(ctx, "extensions"));
  const wellKnown = oauthWellKnown(ctx.config);
  return Bun.serve({
    hostname: ctx.config.host,
    port: ctx.config.port,
    // The most any operation takes (respond.ts): each one reads only what it takes, and refuses the rest unread
    maxRequestBodySize: filesBodyBytes(ctx.config.policy.maxFileBytes),
    idleTimeout: 120,
    fetch: (req, server) => {
      const path = new URL(req.url).pathname;
      if (path === "/v1" || path.startsWith("/v1/")) return api(req, server);
      if (path === MCP_PATH) return mcp.fetch(req, server);
      if (isExtensionPath(path)) return extensionFiles(req);
      return mcp.wellKnown(req) ?? wellKnown(req) ?? web(req);
    },
  });
}
