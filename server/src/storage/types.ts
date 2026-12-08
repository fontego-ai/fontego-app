// The storage contract. The gate is the only writer; adapters only keep and serve history, and keep it in shape
// (objects, pack: storage/upkeep.ts says when).
// Adapters: "disk" (bare repos on the node's disk). Planned: "s3" (disk as cache + bucket as truth),
// "forge" (an existing GitLab/Gitea/GitHub used as storage or mirror).

import type { Commit, PackMode, SearchFile, SearchHit, SyncChange, TreeEntry } from "@fontego/core";

export type { PackMode };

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

/**
 * How a repository keeps its objects. Every write leaves its objects loose, one file each; packing puts them in pack
 * files, compressed against each other (storage/upkeep.ts decides when).
 */
export interface ObjectStats {
  loose: { objects: number; bytes: number };
  /** Pack files: the packs, the objects they hold and their bytes */
  packed: { packs: number; objects: number; bytes: number };
  /** Packs a pack that was cut short left whole, which work as packs and take room until a full pack */
  leftovers: number;
  /** Files of a pack or an object cut short halfway, which nothing reads */
  garbage: { files: number; bytes: number };
}

export type PackOutcome =
  | { status: "packed"; mode: PackMode; before: ObjectStats; after: ObjectStats; seconds: number }
  /** Another process is packing it (`fontego-server repack` beside the server, or the other way round) */
  | { status: "busy"; holder: string }
  /** Not enough free disk for the new packs, which are written before the old ones go */
  | { status: "no_room"; need: number; free: number }
  | { status: "missing" };

/** The repository is being packed by another process, so it can't be removed now. */
export class RepoBusyError extends Error {
  constructor(
    readonly workspace: string,
    readonly holder: string,
  ) {
    super(`The repository of ${workspace} is being packed by another process (${holder}).`);
  }
}

/** The newest commits from `rev`, maybe only those that change `path`. */
export interface LogOptions {
  rev: string;
  /** Only commits that change this file or folder; each still brings all its files */
  path?: string;
  limit: number;
  /**
   * Leave out the first this many of the history `rev` and `path` name, newest first: a page further down a history
   * that, from a fixed commit, never changes
   */
  skip?: number;
  /** Each commit's files, at most this many (the rest are counted in filesTotal) */
  files?: number;
}

/** A history read one commit at a time. */
export interface WalkOptions {
  rev: string;
  /** Leave out this commit and everything it reaches: what came after it */
  not?: string;
  /** Only the line the head moved along: first parents */
  firstParent?: boolean;
  /** Oldest first */
  reverse?: boolean;
  /** Each commit's files, at most this many (the rest are counted in filesTotal) */
  files?: number;
}

export interface RepoStore {
  readonly kind: string;
  create(ws: string): Promise<void>;
  /**
   * Deletes a workspace's repository for good, files and history. A pack of it this process runs is stopped first;
   * one another process runs is a RepoBusyError.
   */
  remove(ws: string): Promise<void>;
  exists(ws: string): Promise<boolean>;
  head(ws: string): Promise<string | null>;
  /** Resolves a commit id or ref to a full commit id, or null */
  resolve(ws: string, rev: string): Promise<string | null>;
  isAncestor(ws: string, ancestor: string, descendant: string): Promise<boolean>;
  entry(ws: string, rev: string, path: string): Promise<Entry | null>;
  /**
   * What each path is at `rev` ("blob", "tree", "commit" for a submodule, with its hash), or null where nothing is: many
   * at once, in one read, whatever their number.
   */
  kinds(ws: string, rev: string, paths: string[]): Promise<Array<{ type: string; hash: string } | null>>;
  tree(ws: string, rev: string, prefix: string, recursive: boolean): Promise<TreeEntry[]>;
  hasBlob(ws: string, hash: string): Promise<boolean>;
  readBlob(ws: string, hash: string): Promise<Uint8Array>;
  /**
   * Commits, newest first. With `files`, each brings what it changed against its first parent (a merge: what it
   * brought), in the same read: never a call per commit.
   */
  log(ws: string, opts: LogOptions): Promise<Commit[]>;
  /**
   * A whole history, one commit at a time, without holding it: for indexing it, or for finding the last change of
   * many paths. Whoever reads stops when they have enough, and the reading stops with them.
   */
  walk(ws: string, opts: WalkOptions): AsyncIterable<Commit>;
  /** What changed between two commits; from=null means the full tree of "to" */
  diff(ws: string, from: string | null, to: string): Promise<SyncChange[]>;
  /** Lines that hold the text (case ignored), at most `limit`, and whether that was all */
  grep(ws: string, rev: string, query: string, prefix: string, limit: number): Promise<{ hits: SearchHit[]; complete: boolean }>;
  /** The files that hold the text and how many of their lines do, at most `limit`, with the totals of all */
  grepFiles(ws: string, rev: string, query: string, prefix: string, limit: number): Promise<{ files: SearchFile[]; total: { files: number; lines: number } }>;
  /** Writes one commit on main with compare-and-swap; returns its id, or null if nothing changed */
  commit(ws: string, input: CommitInput): Promise<string | null>;
  /**
   * Fills a new, empty workspace with a branch's history. Every version of every file goes through `keep`; when it
   * leaves nothing out, the commits come in as they are, with the same ids, else they are rewritten without what it
   * left out. Nothing it leaves out is stored.
   */
  importHistory(ws: string, source: HistorySource, keep: KeepFile): Promise<ImportedHistory>;
  /** How the repository keeps its objects; null when there is no repository, or the adapter has none to keep */
  objects(ws: string): Promise<ObjectStats | null>;
  /**
   * Packs the repository while it is written to: writes never wait for it, and nothing they write is lost. One pack of
   * a repository at a time, across processes. A pack that `signal` stops throws.
   */
  pack(ws: string, mode: PackMode, opts?: { signal?: AbortSignal }): Promise<PackOutcome>;

  // Backups (backup/): each repository as one file, and back.

  /** Every workspace that has a repository here, by id */
  list(): Promise<string[]>;
  /** Every ref of a workspace's repository and the object it points at: what a backup must give back */
  refs(ws: string): Promise<Record<string, string>>;
  /** About how many bytes a workspace's repository takes where it is kept, to know if a backup has room */
  size(ws: string): Promise<number>;
  /**
   * Writes every ref of a workspace's repository, with everything they reach, to one file (a Git bundle), streamed and
   * never held in memory. Returns the refs the file holds, or null for a repository without any (no file is written).
   * Writes go on meanwhile: the file has the refs as they were when it started.
   */
  bundle(ws: string, file: string): Promise<Record<string, string> | null>;
  /** Makes a workspace's repository, which must not exist yet, from a file `bundle` wrote (null: an empty one). Its refs. */
  fromBundle(ws: string, file: string | null): Promise<Record<string, string>>;
}
