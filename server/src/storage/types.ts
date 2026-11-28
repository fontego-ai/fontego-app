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

/** A Git repository on this machine to bring history from (an import, workspaces/import.ts). */
export interface HistorySource {
  gitDir: string;
  /** The branch whose history becomes the workspace's: refs/heads/... */
  ref: string;
}

/** One version of one file in a history being imported; false leaves it out of every commit that has it. */
export type KeepFile = (file: { path: string; mode: string; hash: string }) => Promise<boolean>;

export interface ImportedHistory {
  head: string | null;
  commits: number;
  /** Whether commits had to be rewritten because files were left out (their ids changed) */
  rewritten: boolean;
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
  /**
   * Fills a new, empty workspace with a branch's history. Every version of every file goes through `keep`; when it
   * leaves nothing out, the commits come in as they are, with the same ids, else they are rewritten without what it
   * left out. Nothing it leaves out is stored.
   */
  importHistory(ws: string, source: HistorySource, keep: KeepFile): Promise<ImportedHistory>;
}
