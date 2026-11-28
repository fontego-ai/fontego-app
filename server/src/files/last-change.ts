// The last change of each file and folder: the newest commit on the line the head moved along (first parents) that
// changed it, or for a folder anything below it. A merge counts for what it brought.
//
// One walk per workspace finds them all, from the newest commit back, never one `git log -1 -- path` per entry. It
// stops as soon as it has what was asked for, and is kept: the next folder goes on from where it stopped, and when the
// head moves on, only the new commits are read. The walk belongs to one commit (the head it started from), so it never
// answers for another. A call reads at most BUDGET commits; what it doesn't reach has no last change in the answer,
// which says so, and the next call reads on.

import type { Commit } from "@fontego/core";
import type { RepoStore } from "../storage/types.ts";
import { WriteQueue } from "./changes.ts";

/** Commits one call reads at most: about a second of `git log` on a long history */
export const BUDGET = 50_000;
/** Workspaces whose walk stays in memory, the ones used last */
const KEEP = 16;
/** Every file of a commit: the last change of a path needs them all, even in an import of thousands */
const ALL_FILES = Number.MAX_SAFE_INTEGER;

interface Walk {
  /** The commit the walk started from: what `found` is true of */
  commit: string;
  /** Path → the newest commit that changed it; "" is the whole workspace */
  found: Map<string, Commit>;
  /** The next commit to read (the first parent of the last one read), or null once it reached the start */
  next: string | null;
}

export interface LastChangesFound {
  /** The commit each path last changed in, for the paths found */
  of: Map<string, Commit>;
  /** Whether every path asked for was found (or the walk reached the start: then there is nothing more to find) */
  complete: boolean;
}

/** The folders a path is in, from the closest out to "" (the whole workspace), and the path itself first. */
function* selfAndAbove(path: string): Generator<string> {
  let p = path;
  for (;;) {
    yield p;
    if (p === "") return;
    const slash = p.lastIndexOf("/");
    p = slash < 0 ? "" : p.slice(0, slash);
  }
}

/** Marks what a commit changed, and the folders above: only the first time, which is the newest. */
function mark(walk: Walk, c: Commit, missing: Set<string> | null) {
  // Kept without its files: an import's first commit can list a hundred thousand
  const { files, filesTotal: _, ...kept } = c;
  for (const f of files ?? []) {
    for (const p of selfAndAbove(f.path)) {
      // A folder found before was found with everything above it.
      if (walk.found.has(p)) break;
      walk.found.set(p, kept);
      missing?.delete(p);
    }
  }
}

export class LastChanges {
  private readonly walks = new Map<string, Walk>();
  private readonly queue = new WriteQueue();

  constructor(
    private readonly repos: RepoStore,
    private readonly budget = BUDGET,
  ) {}

  /**
   * The last change of each of these paths as of `rev`. `keep` (for the head) keeps the walk for the next call;
   * an older commit is walked apart and forgotten.
   */
  find(ws: string, rev: string, paths: string[], opts: { keep: boolean }): Promise<LastChangesFound> {
    return this.queue.run(ws, async () => {
      let walk = this.walks.get(ws);
      if (!walk || walk.commit !== rev) {
        const moved = walk && opts.keep ? await this.extend(ws, walk, rev) : null;
        walk = moved ?? { commit: rev, found: new Map(), next: rev };
      }
      const missing = new Set(paths.filter((p) => !walk.found.has(p)));
      if (missing.size && walk.next) await this.readOn(ws, walk, missing);
      if (opts.keep) {
        this.walks.delete(ws);
        this.walks.set(ws, walk);
        while (this.walks.size > KEEP) this.walks.delete(this.walks.keys().next().value!);
      }
      const of = new Map<string, Commit>();
      for (const p of paths) {
        const c = walk.found.get(p);
        if (c) of.set(p, c);
      }
      return { of, complete: of.size === paths.length || walk.next === null };
    });
  }

  /** Reads back from where the walk stopped until every missing path is found, the start, or the budget. */
  private async readOn(ws: string, walk: Walk, missing: Set<string>) {
    let read = 0;
    for await (const c of this.repos.walk(ws, { rev: walk.next!, firstParent: true, files: ALL_FILES })) {
      mark(walk, c, missing);
      walk.next = c.parents[0] ?? null;
      if (!missing.size || ++read >= this.budget) break;
    }
  }

  /**
   * The walk moved on to a newer head: only the commits since are read, and what they changed is newer than anything
   * found before. Null when `rev` doesn't come after the walk's commit on its first-parent line, or too much came
   * since: then it starts afresh.
   */
  private async extend(ws: string, walk: Walk, rev: string): Promise<Walk | null> {
    if (!(await this.repos.isAncestor(ws, walk.commit, rev))) return null;
    const since: Commit[] = [];
    for await (const c of this.repos.walk(ws, { rev, not: walk.commit, firstParent: true, files: ALL_FILES })) {
      since.push(c);
      if (since.length > this.budget) return null;
    }
    if (since[since.length - 1]?.parents[0] !== walk.commit) return null;
    const delta: Walk = { commit: rev, found: new Map(), next: null };
    for (const c of since) mark(delta, c, null);
    for (const [p, c] of delta.found) walk.found.set(p, c);
    walk.commit = rev;
    return walk;
  }
}
