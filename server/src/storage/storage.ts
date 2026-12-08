// The storage a config names, for the workspaces of one data folder: the server's own, or one a backup is restored
// into (backup/restore.ts) before it becomes the server's.

import { join } from "node:path";
import type { Config } from "../config.ts";
import { GitDiskStore } from "./git-disk.ts";
import type { RepoStore } from "./types.ts";

export function openStorage(config: Pick<Config, "storage">, dataDir: string): RepoStore {
  switch (config.storage.type) {
    case "disk":
      return new GitDiskStore(join(dataDir, "repos"));
  }
}
