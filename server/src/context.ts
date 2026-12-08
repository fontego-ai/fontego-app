// Everything an operation can use. Built once at start (server.ts) and passed to every handler.

import type { Database } from "bun:sqlite";
import type { Accounts } from "./accounts/accounts.ts";
import type { People } from "./accounts/people.ts";
import type { Photos } from "./accounts/photos.ts";
import type { HistoryIndex } from "./activity/history.ts";
import type { TokenNotices } from "./accounts/token-notices.ts";
import type { Tokens } from "./accounts/tokens.ts";
import type { Users } from "./accounts/users.ts";
import type { Audit } from "./audit/audit.ts";
import type { Config } from "./config.ts";
import type { Conversations } from "./conversations/conversations.ts";
import type { WriteQueue } from "./files/changes.ts";
import type { LastChanges } from "./files/last-change.ts";
import type { IdentityProvider } from "./identity.ts";
import type { Live } from "./live/live.ts";
import type { Mailer } from "./mail/mailer.ts";
import type { AuthorizationServer } from "./mcp/resource.ts";
import type { Outbox } from "./mail/outbox.ts";
import type { LoginCodes } from "./sessions/login-codes.ts";
import type { Apps } from "./oauth/apps.ts";
import type { ClientDirectory } from "./oauth/clients.ts";
import type { Codes } from "./oauth/codes.ts";
import type { PreferenceStore } from "./preferences/preferences.ts";
import type { HistoryRemovals } from "./removals/removals.ts";
import type { PolicySource } from "./sessions/policies.ts";
import type { Sessions } from "./sessions/sessions.ts";
import type { Settings } from "./settings/settings.ts";
import type { RepoStore } from "./storage/types.ts";
import type { RepoUpkeep } from "./storage/upkeep.ts";
import type { FolderDescriptions } from "./workspaces/folders.ts";
import type { PathRules } from "./workspaces/paths.ts";
import type { Workspaces } from "./workspaces/workspaces.ts";

export interface Context {
  config: Config;
  /** The visible name, mail and session lifetimes: from the config, or as an admin set them */
  settings: Settings;
  db: Database;
  users: Users;
  /** Each person's tokens, for CI and scripts: their scope and their end */
  tokens: Tokens;
  /** The mail a week before a token ends */
  tokenNotices: TokenNotices;
  /** Invitations, passwords, one-time links, signing in */
  accounts: Accounts;
  /** Who sees whom: the directory, one person, a workspace's members */
  people: People;
  /** Each person's photo, with their account */
  photos: Photos;
  loginCodes: LoginCodes;
  /** Signed-in browsers and CLIs, and how long they last */
  sessions: Sessions;
  policies: PolicySource;
  /** OAuth's codes: the CLI signing in through the browser, and apps a person connects */
  codes: Codes;
  /** Who a client of OAuth is: the CLI, or an app by its metadata document */
  clients: ClientDirectory;
  /** The apps people connected through OAuth (MCP clients): what each reaches, until when */
  apps: Apps;
  workspaces: Workspaces;
  /** The paths each workspace protects or rejects */
  pathRules: PathRules;
  /** What goes in each top-level folder of a workspace */
  folders: FolderDescriptions;
  /** Each person's own preferences: their pinned workspaces, how they see files */
  preferences: PreferenceStore;
  audit: Audit;
  repos: RepoStore;
  /** Keeps every repository packed, by itself: a while after each write and when the server starts */
  upkeep: RepoUpkeep;
  /** Every commit of every workspace, read from Git, for the activity across workspaces */
  history: HistoryIndex;
  /** The conversations of each workspace, where agents on different machines talk to each other */
  conversations: Conversations;
  /** The last change of each file and folder, from one walk per workspace that is kept and extended */
  lastChanges: LastChanges;
  /** Paths taken out of a workspace's whole history by a server admin, what each old commit is now, and the copies to undo it */
  removals: HistoryRemovals;
  identity: IdentityProvider;
  /** The authorization server that gives clients access to the MCP (claude.ai, Claude Desktop), when there is one */
  authorization: AuthorizationServer | null;
  /** Live events, the streams that deliver them, and who is in each workspace now */
  live: Live;
  queue: WriteQueue;
  mailer: Mailer;
  outbox: Outbox;
}
