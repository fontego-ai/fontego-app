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

/** What taking paths out of a whole history takes, or would take (removalPlan, removeFromHistory). */
export interface RemovalPlan {
  /** The head it was read at */
  head: string;
  /** Paths asked for that no commit has */
  missing: string[];
  /** Every path taken out, sorted */
  files: string[];
  /** Every content each of them had */
  versions: number;
  /**
   * The blobs only those paths ever had, with their size: what the disk gets back, and what may never come in again.
   * A content another path still has stays (and the empty file is never one).
   */
  blobs: Map<string, number>;
  bytes: number;
  /** Commits whose id changes */
  commits: number;
  /** Of those, the ones that go: they only changed what was taken out */
  dropped: number;
  /** Commits in the history */
  total: number;
}

/** A commit whose id a rewrite changed: what it is now (null: nothing before it is left), and whether it stayed. */
export interface RewrittenCommit {
  old: string;
  new: string | null;
  kept: boolean;
}

/** A history written again without some paths, with the commit on top that says so. */
export interface HistoryRewrite extends RemovalPlan {
  oldHead: string;
  /** The last commit of the new history: the old head without the paths */
  tip: string;
  newHead: string;
  /** Every commit whose id changed, oldest first */
  map: RewrittenCommit[];
}

/** The commit a removal (or putting one back) leaves on top: empty, saying what and who */
export type MarkerCommit = Omit<CommitInput, "parent" | "changes">;

export interface RemoveFromHistoryInput {
  paths: string[];
  /** Where the copy of the repository from before goes, whole (a Git bundle) */
  copy: string;
  /** The commit on top, from what was found to take out */
  marker(plan: RemovalPlan): MarkerCommit;
  /** The new history is written and checked, main still at the old one: if this throws, nothing changes */
  ready(r: HistoryRewrite): Promise<void> | void;
  /** Main is at the new history; the old objects are still on disk */
  moved(r: HistoryRewrite): Promise<void> | void;
}

export interface RemovalOutcome {
  rewrite: HistoryRewrite;
  /** What the repository took on disk before, and after */
  before: number;
  after: number;
}

export interface PutBackInput {
  /** The copy removeFromHistory left */
  copy: string;
  /** The head in the copy: main before the removal */
  oldHead: string;
  /** The removal's own commit: what was written after it goes back on top of oldHead */
  marker: string;
  putBack: MarkerCommit;
  ready(r: PutBack): Promise<void> | void;
}

export interface PutBack {
  head: string;
  /** The last commit put back, under newHead */
  parent: string;
  newHead: string;
  /** The commits written after the removal, and what each is now */
  map: RewrittenCommit[];
}

/** Not enough free disk for a job that writes before it frees (a removal's copy and new pack, a put back). */
export class NoRoomError extends Error {
  constructor(
    readonly need: number,
    readonly free: number,
  ) {
    super(`It needs ${need} bytes free on the disk, and there are ${free}.`);
  }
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

  // Taking paths out of a whole history (removals/), and putting them back.

  /** What taking these paths out of every commit would take; null when the workspace has no commits. Nothing changes. */
  removalPlan(ws: string, paths: string[]): Promise<RemovalPlan | null>;
  /**
   * Takes paths out of every commit, the one exception to never dropping anything: first a copy of the whole
   * repository, then the new history apart, checked, then main moves to it (compare-and-swap), and what only the old
   * history reached goes from the disk. Holds the repository's pack lock throughout (RepoBusyError if another holds
   * it); the caller holds its writes. NoRoomError, before anything, if the copy and the new pack don't fit.
   */
  removeFromHistory(ws: string, input: RemoveFromHistoryInput): Promise<RemovalOutcome>;
  /** Undoes a removal from its copy: the history from before, with every commit written since on top. */
  putBack(ws: string, input: PutBackInput): Promise<PutBack>;
  /**
   * What a removal left on disk goes now (after one that stopped before it could): the reflogs, then everything no ref
   * reaches. Holds the pack lock; the caller holds the writes. Returns what the objects take after.
   */
  forgetUnreachable(ws: string): Promise<number>;
  /** Takes away what a removal cut short left in the repository: its refs apart. Nothing else changes. */
  dropRewriteRefs(ws: string): Promise<void>;
}
