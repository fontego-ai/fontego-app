// Everything a route can use. Built once at start (server.ts) and passed to every handler.

import type { Database } from "bun:sqlite";
import type { Tokens } from "./accounts/tokens.ts";
import type { Users } from "./accounts/users.ts";
import type { Audit } from "./audit/audit.ts";
import type { Config } from "./config.ts";
import type { WriteQueue } from "./files/changes.ts";
import type { EventBus } from "./files/events.ts";
import type { IdentityProvider } from "./identity.ts";
import type { LoginCodes } from "./sessions/login-codes.ts";
import type { RepoStore } from "./storage/types.ts";
import type { Workspaces } from "./workspaces/workspaces.ts";

export interface Context {
  config: Config;
  db: Database;
  users: Users;
  tokens: Tokens;
  loginCodes: LoginCodes;
  workspaces: Workspaces;
  audit: Audit;
  repos: RepoStore;
  identity: IdentityProvider;
  bus: EventBus;
  queue: WriteQueue;
}
