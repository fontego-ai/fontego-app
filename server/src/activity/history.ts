// The commits of every workspace in the database, so the activity of many workspaces is one query instead of a walk
// through each history on every call. Git is the truth and this is read from it: every commit, imported ones too,
// with what the change log says of who wrote it (activity/changes.ts).
//
// It keeps itself up to date: after every write and import (before the live event goes out, so whoever gets the
// event finds the commit here), and at start for every workspace. Each time it reads only what came after the head it
// has; if that head is no longer in the history (an interrupted creation started over, a restored backup), it reads the
// whole history again. A workspace that isn't up to date is in `pending`, and the activity says so instead of passing
// a partial list for a whole one.

import type { Database } from "bun:sqlite";
import { FILES_PER_CHANGE, type Commit, type CommitFile } from "@fontego/core";
import type { Audit } from "../audit/audit.ts";
import { now } from "../db/database.ts";
import { WriteQueue } from "../files/changes.ts";
import type { RepoStore } from "../storage/types.ts";
import type { Workspaces } from "../workspaces/workspaces.ts";
import { gateWriters, secondsOf, type GateWriter } from "./changes.ts";

/** Commits go into the database in transactions of this many */
const BATCH = 500;
/** A workspace that failed to catch up is tried again at most this often, from the activity's calls */
const RETRY_MS = 60_000;

/** One commit as the activity reads it back. */
export interface CommitRow {
  id: number;
  workspace_id: number;
  commit_id: string;
  parents: string;
  at: number;
  date: string;
  author_name: string;
  author_email: string;
  message: string;
  trailers: string;
  user_id: number | null;
  token_id: number | null;
  session_id: number | null;
  app_id: number | null;
  agent: string | null;
  client: string | null;
  files: string;
  files_total: number;
}

/** A place in the activity: the last row of a page. Newer rows come before it, older ones after. */
export interface Cursor {
  at: number;
  id: number;
}

/** The cursor as the API gives it: opaque, but only a place, so a changed one only moves where the page starts. */
export const encodeCursor = (c: Cursor) => Buffer.from(`${c.at}:${c.id}`).toString("base64url");

export function decodeCursor(text: string): Cursor | null {
  const m = /^(-?\d{1,15}):(\d{1,15})$/.exec(Buffer.from(text, "base64url").toString("latin1"));
  return m ? { at: Number(m[1]), id: Number(m[2]) } : null;
}

/** Whose changes: an account (the gate's commits by its id, anything else by its email), or an author with no account. */
export type PersonFilter = { userId: number; email: string } | { userId: null; email: string };

export interface ActivityFilter {
  /** The workspaces to read, by id: those the caller may read, already chosen */
  workspaceIds: number[];
  person?: PersonFilter;
  kind?: "people" | "agents";
  limit: number;
  cursor: Cursor | null;
}

/** A commit row as a Commit, without who made it (activity/changes.ts adds that). */
export function commitOf(r: CommitRow, withFiles: boolean): Commit {
  return {
    commit: r.commit_id,
    parents: r.parents ? r.parents.split(" ") : [],
    author: { name: r.author_name, email: r.author_email },
    date: r.date,
    message: r.message,
    trailers: JSON.parse(r.trailers) as Record<string, string>,
    ...(withFiles ? { files: JSON.parse(r.files) as CommitFile[], filesTotal: r.files_total } : {}),
  };
}

/** What the change log said of a row's commit, if the gate wrote it. */
export const writerOfRow = (r: CommitRow): GateWriter | null =>
  r.user_id === null ? null : { userId: r.user_id, tokenId: r.token_id, sessionId: r.session_id, appId: r.app_id, agent: r.agent, client: r.client ?? "" };

/** Where a workspace's history ends: its head and the commit there, as the commit index has them */
export interface HeadOf {
  head: string | null;
  last: CommitRow | null;
}

export class HistoryIndex {
  /** Workspaces whose rows may be behind their history: never read yet, or a catch-up that failed */
  private readonly behind = new Set<string>();
  /** Workspaces found up to date since this process started: their head can be read here instead of from Git */
  private readonly current = new Set<string>();
  private readonly queue = new WriteQueue();
  /** The catch-up at start goes first */
  private lastRetry = Date.now();
  private retrying = false;

  constructor(
    private readonly db: Database,
    private readonly repos: RepoStore,
    private readonly workspaces: Workspaces,
    private readonly audit: Audit,
  ) {
    // Not checked since this process started: one may never have been read (a database from before this index), or a
    // crash may have come between a commit and its row here. The catch-up at start clears them one by one.
    const all = db.query("SELECT slug FROM workspaces WHERE creating IS NULL").all() as Array<{ slug: string }>;
    for (const { slug } of all) this.behind.add(slug);
  }

  /** The workspaces whose changes may be missing for now. */
  pending(): string[] {
    return [...this.behind].sort();
  }

  /**
   * The head and last commit of these workspaces in one query, for those found up to date since this process started
   * (a write brings its commit here before it answers). The others aren't in the answer: ask Git for them.
   */
  heads(workspaces: Array<{ id: number; slug: string }>): Map<number, HeadOf> {
    const known = workspaces.filter((w) => this.current.has(w.slug));
    const out = new Map<number, HeadOf>();
    if (!known.length) return out;
    const rows = this.db
      .query(
        `SELECT i.workspace_id AS indexed, i.head AS indexed_head, c.* FROM commit_index i
           LEFT JOIN commits c ON c.workspace_id = i.workspace_id AND c.commit_id = i.head
          WHERE i.workspace_id IN (${known.map(() => "?").join(", ")})`,
      )
      .all(...known.map((w) => w.id)) as Array<CommitRow & { indexed: number; indexed_head: string | null }>;
    for (const r of rows) out.set(r.indexed, { head: r.indexed_head, last: r.indexed_head && r.commit_id ? r : null });
    return out;
  }

  /** Brings one workspace's rows up to its history. Calls for the same workspace go one after the other. */
  catchUp(slug: string): Promise<void> {
    return this.queue.run(slug, () => this.read(slug));
  }

  /** At start: every workspace, one after the other. A failure is logged, and tried again later. */
  async catchUpAll(): Promise<void> {
    for (const w of this.workspaces.listAll()) {
      try {
        await this.catchUp(w.slug);
      } catch (e) {
        console.error(`history of ${w.slug}: ${(e as Error).message}; it will be read again later`);
      }
    }
  }

  /** Tries the workspaces that are behind again, at most every RETRY_MS: the activity calls it, and never waits. */
  retryNowAndThen(recover: (slug: string) => Promise<unknown>) {
    if (this.retrying || !this.behind.size || Date.now() - this.lastRetry < RETRY_MS) return;
    this.lastRetry = Date.now();
    void this.retryBehind(recover);
  }

  /**
   * Reads the workspaces that are behind again, one at a time. One whose change log misses a row has it rebuilt first
   * (`recover`, files/write.ts), since only then can its commits say who wrote them.
   */
  async retryBehind(recover: (slug: string) => Promise<unknown>) {
    if (this.retrying) return;
    this.retrying = true;
    try {
      for (const slug of [...this.behind]) {
        try {
          if (this.audit.unrecorded.has(slug)) await recover(slug);
          await this.catchUp(slug);
        } catch (e) {
          console.error(`history of ${slug}: ${(e as Error).message}; it will be read again later`);
        }
      }
    } finally {
      this.retrying = false;
    }
  }

  /**
   * Forgets what was read of a workspace's history: a creation that takes over an interrupted one starts from an empty
   * repository, whatever the one before had put here.
   */
  forget(workspaceId: number, slug: string) {
    this.db.transaction(() => {
      this.db.query("DELETE FROM commits WHERE workspace_id = ?").run(workspaceId);
      this.db.query("DELETE FROM commit_index WHERE workspace_id = ?").run(workspaceId);
    })();
    this.current.delete(slug);
  }

  private async read(slug: string) {
    // One still being created too: an import's history goes in before the workspace is shown to anyone
    const row = this.workspaces.find(slug);
    if (!row) {
      this.behind.delete(slug);
      this.current.delete(slug);
      return;
    }
    // Who wrote a commit comes from the change log; while it misses rows, recoverChanges goes first and calls again.
    if (this.audit.unrecorded.has(slug)) {
      this.behind.add(slug);
      this.current.delete(slug);
      return;
    }
    this.behind.add(slug);
    this.current.delete(slug);
    const head = await this.repos.head(slug);
    const known = this.db.query("SELECT head FROM commit_index WHERE workspace_id = ?").get(row.id) as { head: string | null } | null;
    if (known && known.head === head) {
      this.behind.delete(slug);
      this.current.add(slug);
      return;
    }
    let from = known?.head ?? null;
    if (from && !(head && (await this.repos.isAncestor(slug, from, head)))) {
      // The history it had is gone: read it all again.
      this.db.query("DELETE FROM commits WHERE workspace_id = ?").run(row.id);
      from = null;
    }
    if (head) {
      let batch: Commit[] = [];
      for await (const c of this.repos.walk(slug, { rev: head, ...(from ? { not: from } : {}), reverse: true, files: FILES_PER_CHANGE })) {
        batch.push(c);
        if (batch.length >= BATCH) {
          this.insert(row.id, slug, batch);
          batch = [];
        }
      }
      if (batch.length) this.insert(row.id, slug, batch);
    }
    this.db
      .query("INSERT INTO commit_index (workspace_id, head, updated_at) VALUES (?, ?, ?) ON CONFLICT (workspace_id) DO UPDATE SET head = excluded.head, updated_at = excluded.updated_at")
      .run(row.id, head, now());
    this.behind.delete(slug);
    this.current.add(slug);
  }

  /** Oldest first, so ids follow the history; one already there (a catch-up cut short) stays as it was. */
  private insert(workspaceId: number, slug: string, commits: Commit[]) {
    const writers = gateWriters(this.db, slug, commits);
    const stmt = this.db.query(
      `INSERT OR IGNORE INTO commits (workspace_id, commit_id, parents, at, date, author_name, author_email, message, trailers,
         user_id, token_id, session_id, app_id, agent, client, files, files_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.transaction(() => {
      for (const c of commits) {
        const w = writers.get(c.commit);
        stmt.run(
          workspaceId,
          c.commit,
          c.parents.join(" "),
          secondsOf(c.date),
          c.date,
          c.author.name,
          c.author.email,
          c.message,
          JSON.stringify(c.trailers),
          w?.userId ?? null,
          w?.tokenId ?? null,
          w?.sessionId ?? null,
          w?.appId ?? null,
          w?.agent ?? null,
          w ? w.client : null,
          JSON.stringify(c.files ?? []),
          c.filesTotal ?? 0,
        );
      }
    })();
  }

  /**
   * One page of changes, newest first: one query, which reads at most a page from each workspace through the index
   * its filter calls for (migrations.ts), never the whole table. Returns one row more than the limit when there are
   * older ones, so the caller knows to give a cursor.
   */
  page(f: ActivityFilter): CommitRow[] {
    if (!f.workspaceIds.length) return [];
    const where = [`workspace_id IN (${f.workspaceIds.map(() => "?").join(", ")})`];
    const args: Array<string | number> = [...f.workspaceIds];
    if (f.cursor) {
      // Written so the index takes the date as a range: with an OR around it, SQLite reads every row to sort them
      where.push("at <= ? AND (at < ? OR id < ?)");
      args.push(f.cursor.at, f.cursor.at, f.cursor.id);
    }
    // As the index has it (commits_kind), so SQLite uses it
    if (f.kind) where.push(`(agent IS NOT NULL) = ${f.kind === "agents" ? 1 : 0}`);
    const n = Math.max(1, Math.floor(f.limit)) + 1;
    const page = (extra: string) => `SELECT * FROM commits WHERE ${[...where, extra].join(" AND ")} ORDER BY at DESC, id DESC LIMIT ${n}`;
    if (!f.person) return this.db.query(page("1")).all(...args) as CommitRow[];
    // Someone's changes are of two kinds, each with its own index: an OR would read them all to sort them.
    const byEmail = page("user_id IS NULL AND author_email = ? COLLATE NOCASE");
    if (f.person.userId === null) return this.db.query(byEmail).all(...args, f.person.email) as CommitRow[];
    const byId = page("user_id = ?");
    return this.db
      .query(`SELECT * FROM (SELECT * FROM (${byId}) UNION ALL SELECT * FROM (${byEmail})) ORDER BY at DESC, id DESC LIMIT ${n}`)
      .all(...args, f.person.userId, ...args, f.person.email) as CommitRow[];
  }
}
