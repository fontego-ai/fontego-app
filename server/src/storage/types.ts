// The storage contract. The gate is the only writer; adapters only keep and serve history.
// Adapters: "disk" (bare repos on the node's disk). Planned: "s3" (disk as cache + bucket as truth),
// "forge" (an existing GitLab/Gitea/GitHub used as storage or mirror).

import type { Commit, SearchHit, SyncChange, TreeEntry } from "@fontego/core";

export interface Entry {
  path: string;
  type: "blob" | "tree";
  mode: string;
  hash: string;
  size: number | null;
}

export type WriteChange =
  | { kind: "put"; path: string; bytes: Uint8Array; mode: string }
  | { kind: "delete"; path: string };

export interface CommitInput {
  /** Expected current head; the write fails with StaleHeadError if someone else moved it */
  parent: string | null;
  changes: WriteChange[];
  author: { name: string; email: string };
  message: string;
  trailers?: Record<string, string>;
}

export class StaleHeadError extends Error {
  constructor(readonly workspace: string) {
    super(`The head of ${workspace} moved during the write.`);
  }
}

export interface RepoStore {
  readonly kind: string;
  create(ws: string): Promise<void>;
  /** Deletes a workspace's repository for good, files and history */
  remove(ws: string): Promise<void>;
  exists(ws: string): Promise<boolean>;
  head(ws: string): Promise<string | null>;
  /** Resolves a commit id or ref to a full commit id, or null */
  resolve(ws: string, rev: string): Promise<string | null>;
  isAncestor(ws: string, ancestor: string, descendant: string): Promise<boolean>;
  entry(ws: string, rev: string, path: string): Promise<Entry | null>;
  tree(ws: string, rev: string, prefix: string, recursive: boolean): Promise<TreeEntry[]>;
  hasBlob(ws: string, hash: string): Promise<boolean>;
  readBlob(ws: string, hash: string): Promise<Uint8Array>;
  log(ws: string, opts: { rev: string; path?: string; limit: number }): Promise<Commit[]>;
  /** What changed between two commits; from=null means the full tree of "to" */
  diff(ws: string, from: string | null, to: string): Promise<SyncChange[]>;
  grep(ws: string, rev: string, query: string, prefix: string, limit: number): Promise<SearchHit[]>;
  /** Writes one commit on main with compare-and-swap; returns its id, or null if nothing changed */
  commit(ws: string, input: CommitInput): Promise<string | null>;
}
