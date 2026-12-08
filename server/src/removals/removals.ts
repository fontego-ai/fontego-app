// Taking files and folders out of a workspace's whole history (server admins), and putting them back from the copy
// kept a while. The repository does the rewriting (storage: removeFromHistory, putBack); this keeps everything else in
// step: the workspace takes no writes meanwhile, the change log and the activity follow the new commits, every commit
// id a client still holds leads to its new one, the contents taken out never come in again, and a server that stopped
// halfway finishes or undoes what it was doing when it starts.
//
// A removal goes: its row ("running"), the change log saved beside the copy, the copy and the new history (storage),
// what each old commit is now and the contents taken out (before main moves), main moves, the change log follows
// ("freeing"), the old objects go from the disk ("done"). Putting one back: the history from the copy with what was
// written since on top ("undoing" once written, before main moves), main moves, the change log from the copy ("undone").

import type { Database } from "bun:sqlite";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { formatBytes, normalizePath, PathError, REMOVAL_COPY_DAYS, type HistoryRemoval, type HistoryRemovalStatus, type PersonRef } from "@fontego/core";
import type { Context } from "../context.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import type { AuditCredential } from "../audit/audit.ts";
import type { Credential } from "@fontego/core";
import { indexHistory, writerOf, writerTrailers, type Writer } from "../files/write.ts";
import { notifyLive } from "../live/live.ts";
import { matcher } from "../storage/rewrite.ts";
import { NoRoomError, RepoBusyError, type HistoryRewrite, type RemovalPlan, type RewrittenCommit } from "../storage/types.ts";

/** How long a call waits for a removal (or putting one back) to end before answering that it runs */
export const REMOVAL_WAIT_MS = 20_000;
/** How often copies past their date go, and space a removal couldn't free is freed again */
const SWEEP_MS = 3_600_000;
/** How many of the files taken out a removal names */
const SAMPLE = 20;

/** Some of the files that go, at least one under each path asked for (so a folder still reads as one), sorted. */
function sampleOf(paths: string[], files: string[]): string[] {
  const under = matcher(paths);
  const first = new Map<string, string>();
  for (const f of files) {
    const p = under(f);
    if (p !== null && !first.has(p)) first.set(p, f);
  }
  const picked = new Set([...first.values()].slice(0, SAMPLE));
  for (const f of files) {
    if (picked.size >= SAMPLE) break;
    picked.add(f);
  }
  return [...picked].sort();
}
const BUNDLE = "repo.bundle";
const CHANGES = "changes.json";
const UNDO = "undo.json";

interface Row {
  workspace_id: number;
  id: number;
  paths: string;
  status: Exclude<HistoryRemovalStatus, "check">;
  user_id: number | null;
  old_head: string;
  new_head: string | null;
  undo_head: string | null;
  missing: string;
  sample: string;
  files: number;
  versions: number;
  bytes: number;
  commits: number;
  dropped: number;
  total: number;
  disk_before: number;
  disk_after: number | null;
  copy_bytes: number | null;
  copy_until: string | null;
  changes_until: number;
  error: string | null;
  created_at: string;
  finished_at: string | null;
  undone_by: number | null;
  undone_at: string | null;
}

/** A workspace, as a removal needs it */
interface Ws {
  id: number;
  slug: string;
}

/** A commit id a client still holds, as it is now */
export interface Translated {
  /** The commit it is now; null when nothing of the history before it is left */
  rev: string | null;
  /** The removals it went through: what they took out is what the client may still have */
  removals: number[];
}

/** Who a removal's own commit is from, for its row of the change log */
interface MarkerWriter {
  userId: number;
  by: Credential | AuditCredential | null;
  client: string;
  agent: string | null;
}

const markerWriter = (who: Writer): MarkerWriter => ({ userId: who.user.id, by: who.by, client: who.client, agent: who.agent });

/** A job's end, or false once `ms` have gone by without it */
async function within(job: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  try {
    return await Promise.race([job.then(() => true), wait]);
  } finally {
    clearTimeout(timer);
  }
}

/** A row of the change log, as it is stored */
type ChangeRow = Record<string, unknown> & { id: number; commit_id: string; parent: string | null; paths: string };

const now = () => new Date().toISOString();

/** A path for a command line: as is when the shell leaves it so, else in single quotes. */
const shellArg = (p: string) => (/^[A-Za-z0-9._/@%+=:,-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

/**
 * The paths of a removal as people read them, without those its history never had: a folder ends in "/", the last
 * after "and", and past three, how many more.
 */
function named(paths: string[], files: string[], missing: string[] = []): string {
  const folder = (p: string) => files.some((f) => f.startsWith(`${p}/`));
  const shown = paths.filter((p) => !missing.includes(p)).map((p) => (folder(p) ? `${p}/` : p));
  if (shown.length > 3) return `${shown.slice(0, 3).join(", ")} and ${shown.length - 3} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : (shown[0] ?? "");
}

/**
 * The paths a removal is asked for, as the workspace has them: each normalized, a trailing "/" allowed (a folder), each
 * once, and none inside another asked for (the folder covers it).
 */
export function removalPaths(asked: string | string[]): string[] {
  const list = (Array.isArray(asked) ? asked : [asked]).map((p) => p.trim().replace(/\/+$/, ""));
  const out: string[] = [];
  for (const raw of list) {
    let p: string;
    try {
      p = normalizePath(raw);
    } catch (e) {
      if (e instanceof PathError) throw badRequest(e.code, `${raw || "(empty)"}: ${e.message}`, e.hint);
      throw e;
    }
    if (!out.includes(p)) out.push(p);
  }
  const under = matcher(out);
  return out.filter((p) => {
    const slash = p.lastIndexOf("/");
    return slash < 0 || under(p.slice(0, slash)) === null;
  });
}

export class HistoryRemovals {
  /** The workspaces whose history is being rewritten now, with the removal: their writes are refused meanwhile */
  private readonly busy = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** How long a call waits for the job before answering that it runs (tests make it short) */
  waitMs = REMOVAL_WAIT_MS;

  constructor(
    private readonly db: Database,
    private readonly dataDir: string,
  ) {}

  private dirOf(workspaceId: number, id: number) {
    return join(this.dataDir, "removals", String(workspaceId), String(id));
  }

  // --- what the rest of the server asks ---

  /** Whether a workspace's history is being rewritten now. */
  rewriting(slug: string): boolean {
    return this.busy.has(slug);
  }

  /** The 503 a write gets while its workspace's history is rewritten: nothing is written, and it comes back later. */
  checkWritable(slug: string) {
    if (!this.busy.has(slug)) return;
    throw new ApiError(
      503,
      "history_rewriting",
      `A server admin is taking paths out of the history of "${slug}" right now; nothing was written.`,
      "Try again in a few minutes: fontego sync and watch try again by themselves.",
    );
  }

  /**
   * What a commit id a client holds (a copy's base, a link's revision) is now: itself when the workspace still has it
   * and no removal rewrote it, the commit it became (through every removal since, in turn), or null when it is no
   * commit of the workspace's, before or after. A prefix of 7 or more characters works for a commit that is gone too.
   */
  async translate(ctx: Context, ws: Ws, rev: string): Promise<Translated | null> {
    const direct = await ctx.repos.resolve(ws.slug, rev);
    if (!this.db.query("SELECT 1 FROM history_map WHERE workspace_id = ? LIMIT 1").get(ws.id)) return direct ? { rev: direct, removals: [] } : null;
    const exact = this.db.query<{ new_id: string | null; removal: number }, [number, string]>("SELECT new_id, removal FROM history_map WHERE workspace_id = ? AND old_id = ?");
    // Until the old objects go, an old commit still resolves: the map knows it went
    let step = direct ? exact.get(ws.id, direct) : null;
    if (!direct) {
      if (!/^[0-9a-f]{7,64}$/.test(rev)) return null;
      const found = this.db
        .query<{ new_id: string | null; removal: number }, [number, string, string]>("SELECT new_id, removal FROM history_map WHERE workspace_id = ? AND old_id >= ? AND old_id < ? LIMIT 2")
        .all(ws.id, rev, `${rev}g`);
      if (found.length !== 1) return null;
      step = found[0]!;
    }
    if (!step) return { rev: direct, removals: [] };
    const removals: number[] = [];
    for (let hops = 0; step; hops++) {
      if (hops > 1000) throw new Error(`The commit map of ${ws.slug} goes round in a circle.`);
      removals.push(step.removal);
      const at: string | null = step.new_id;
      if (at === null) return { rev: null, removals };
      const next = exact.get(ws.id, at);
      if (!next) {
        const r = await ctx.repos.resolve(ws.slug, at);
        return r ? { rev: r, removals } : null;
      }
      step = next;
    }
    return null;
  }

  /**
   * The paths those removals took out, of the ones that still stand: what a client from before may still have. One
   * still running counts: a commit translates through it only once main has moved (before, the new id isn't main's).
   */
  removedPaths(workspaceId: number, removals: number[]): string[] {
    if (!removals.length) return [];
    const rows = this.db
      .query<{ paths: string }, [number]>(`SELECT paths FROM history_removals WHERE workspace_id = ? AND id IN (${removals.map(Number).join(",")}) AND status IN ('running', 'freeing', 'done') ORDER BY id`)
      .all(workspaceId);
    return [...new Set(rows.flatMap((r) => JSON.parse(r.paths) as string[]))];
  }

  /** Whether a content (a blob's hash) was taken out of a workspace's history, for each write; undefined when none was. */
  removedContent(workspaceId: number): ((hash: string) => boolean) | undefined {
    if (!this.db.query("SELECT 1 FROM removed_blobs WHERE workspace_id = ? LIMIT 1").get(workspaceId)) return undefined;
    const q = this.db.query("SELECT 1 FROM removed_blobs WHERE workspace_id = ? AND hash = ?");
    return (hash) => q.get(workspaceId, hash) !== null;
  }

  // --- reading them ---

  private row(workspaceId: number, id: number): Row | null {
    return this.db.query<Row, [number, number]>("SELECT * FROM history_removals WHERE workspace_id = ? AND id = ?").get(workspaceId, id);
  }

  private last(workspaceId: number): Row | null {
    return this.db.query<Row, [number]>("SELECT * FROM history_removals WHERE workspace_id = ? ORDER BY id DESC LIMIT 1").get(workspaceId);
  }

  list(ctx: Context, ws: Ws): HistoryRemoval[] {
    const rows = this.db.query<Row, [number]>("SELECT * FROM history_removals WHERE workspace_id = ? ORDER BY id DESC").all(ws.id);
    const last = rows[0]?.id;
    return rows.map((r) => this.view(ctx, ws, r, r.id === last));
  }

  get(ctx: Context, ws: Ws, id: number): HistoryRemoval {
    const r = this.row(ws.id, id);
    if (!r) throw notFound(`"${ws.slug}" has no removal ${id}.`, `List them with \`fontego admin history removals ${ws.slug}\`.`);
    return this.view(ctx, ws, r, this.last(ws.id)?.id === id);
  }

  private view(ctx: Context, ws: Ws, r: Row, last: boolean): HistoryRemoval {
    const paths = JSON.parse(r.paths) as string[];
    const sample = JSON.parse(r.sample) as string[];
    const person = (id: number | null): PersonRef | null => {
      const u = id === null ? null : ctx.users.byId(id);
      return u ? { email: u.email, name: u.name } : null;
    };
    const copy = r.copy_bytes !== null && r.copy_until ? { bytes: r.copy_bytes, until: r.copy_until } : null;
    const undoable = last && r.status === "done" && copy !== null;
    const what = named(paths, sample, JSON.parse(r.missing) as string[]);
    const amounts = `${r.files} file(s), ${r.versions} version(s), ${formatBytes(r.bytes)}`;
    let summary: string;
    let next: string;
    switch (r.status) {
      case "running":
      case "freeing":
        summary = `Taking ${what} (${amounts}) out of every commit of ${ws.slug}; it takes no writes until it ends.`;
        next = `See how it goes: fontego admin history removals ${ws.slug}`;
        break;
      case "done":
        summary = `${what} (${amounts}) went from every commit of ${ws.slug}: ${r.commits} commit(s) changed, ${r.dropped} of them went${r.disk_after !== null ? `; its repository went from ${formatBytes(r.disk_before)} to ${formatBytes(r.disk_after)}` : ""}.`;
        next = undoable
          ? `Undo it until ${copy!.until.slice(0, 10)}: fontego admin history undo ${ws.slug} ${r.id} --yes`
          : copy
            ? `Its copy from before goes ${copy.until.slice(0, 10)}; drop it now: fontego admin history drop-copy ${ws.slug} ${r.id} --yes`
            : "Its copy from before is gone: it can't be undone.";
        break;
      case "failed":
        summary = `Taking ${what} out of the history of ${ws.slug} failed, and nothing changed: ${r.error ?? "no reason given"}`;
        next = `Try it again: fontego admin history remove ${ws.slug} ${paths.map(shellArg).join(" ")} --yes`;
        break;
      case "undoing":
        summary = `Putting ${what} back in the history of ${ws.slug}; it takes no writes until it ends.`;
        next = `See how it goes: fontego admin history removals ${ws.slug}`;
        break;
      case "undone":
        summary = `${what} went from the history of ${ws.slug} and came back${r.undone_at ? ` on ${r.undone_at.slice(0, 10)}` : ""}.`;
        next = "Nothing to do.";
        break;
    }
    return {
      id: r.id,
      workspace: ws.slug,
      paths,
      status: r.status,
      missing: JSON.parse(r.missing) as string[],
      files: r.files,
      versions: r.versions,
      bytes: r.bytes,
      commits: r.commits,
      dropped: r.dropped,
      total: r.total,
      sample,
      disk: { before: r.disk_before, after: r.disk_after },
      copy,
      undoable,
      by: person(r.user_id),
      at: r.created_at,
      finishedAt: r.finished_at,
      error: r.error,
      summary,
      next,
    };
  }

  // --- checking and taking out ---

  /** What taking these paths out would do, with nothing done; a 422 when it can't be done. */
  async check(ctx: Context, ws: Ws, asked: string | string[]): Promise<HistoryRemoval> {
    const paths = removalPaths(asked);
    const plan = await this.plan(ctx, ws, paths);
    const before = await this.diskOf(ctx, ws.slug);
    const what = named(paths, plan.files, plan.missing);
    return {
      id: null,
      workspace: ws.slug,
      paths,
      status: "check",
      missing: plan.missing,
      files: plan.files.length,
      versions: plan.versions,
      bytes: plan.bytes,
      commits: plan.commits,
      dropped: plan.dropped,
      total: plan.total,
      sample: sampleOf(paths, plan.files),
      disk: { before, after: null },
      copy: null,
      undoable: false,
      by: null,
      at: null,
      finishedAt: null,
      error: null,
      summary: `Nothing was removed. It would take ${what} (${plan.files.length} file(s), ${plan.versions} version(s), ${formatBytes(plan.bytes)}) out of every commit of ${ws.slug}: ${plan.commits} of its ${plan.total} commit(s) would change, ${plan.dropped} of them go.`,
      next: `Do it: fontego admin history remove ${ws.slug} ${paths.map(shellArg).join(" ")} --yes`,
    };
  }

  private async plan(ctx: Context, ws: Ws, paths: string[]): Promise<RemovalPlan> {
    const plan = await ctx.repos.removalPlan(ws.slug, paths);
    if (!plan) throw new ApiError(422, "empty_history", `"${ws.slug}" has no history yet: there is nothing to take out.`);
    if (!plan.files.length) {
      throw new ApiError(422, "not_in_history", `${paths.join(", ")} ${paths.length === 1 ? "is" : "are"} in no commit of "${ws.slug}": nothing to take out.`, `A path is as the workspace has it, letter case too: fontego log ${ws.slug} PATH shows its history.`);
    }
    if (plan.total === plan.dropped) {
      throw new ApiError(422, "nothing_left", `Taking ${paths.join(", ")} out would leave "${ws.slug}" without a single commit.`, `That is deleting the workspace: fontego admin workspaces archive ${ws.slug}, then delete.`);
    }
    return plan;
  }

  private async diskOf(ctx: Context, slug: string): Promise<number> {
    const o = await ctx.repos.objects(slug);
    return o ? o.loose.bytes + o.packed.bytes + o.garbage.bytes : 0;
  }

  /** One job at a time in a workspace, and none while its history is being rewritten. */
  private reserve(slug: string) {
    if (this.busy.has(slug)) {
      throw new ApiError(409, "history_rewriting", `The history of "${slug}" is being rewritten right now.`, `Wait for it to end: fontego admin history removals ${slug}`);
    }
    this.busy.set(slug, 0);
  }

  /**
   * Takes the paths out of every commit. Answers when it is done, or when it has run a while (then `finished` is
   * false, and it goes on: the workspace's `history` event says when it ends).
   */
  async remove(ctx: Context, ws: Ws, asked: string | string[], keepDays: number | undefined, who: Writer): Promise<{ removal: HistoryRemoval; finished: boolean }> {
    const paths = removalPaths(asked);
    this.reserve(ws.slug);
    let id: number;
    try {
      const unfinished = this.db.query<Row, [number]>("SELECT * FROM history_removals WHERE workspace_id = ? AND status IN ('running', 'freeing', 'undoing') LIMIT 1").get(ws.id);
      if (unfinished) {
        throw new ApiError(409, "history_rewriting", `Removal ${unfinished.id} of "${ws.slug}" hasn't finished.`, `Wait for it: fontego admin history removals ${ws.slug}`);
      }
      const plan = await this.plan(ctx, ws, paths);
      id = (this.last(ws.id)?.id ?? 0) + 1;
      this.db
        .query(
          `INSERT INTO history_removals (workspace_id, id, paths, status, user_id, old_head, missing, sample, files, versions, bytes, commits, dropped, total, disk_before, created_at)
           VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ws.id, id, JSON.stringify(paths), who.user.id, plan.head, JSON.stringify(plan.missing), JSON.stringify(sampleOf(paths, plan.files)), plan.files.length, plan.versions, plan.bytes, plan.commits, plan.dropped, plan.total, await this.diskOf(ctx, ws.slug), now());
      this.busy.set(ws.slug, id);
    } catch (e) {
      this.busy.delete(ws.slug);
      throw e;
    }
    this.announce(ctx, ws, id, "running", paths);
    const keep = keepDays ?? REMOVAL_COPY_DAYS.default;
    const job = this.run(ctx, ws, id, paths, keep, who).finally(() => this.busy.delete(ws.slug));
    const finished = await within(job, this.waitMs);
    return { removal: this.get(ctx, ws, id), finished };
  }

  /** The rewrite itself, after every write in flight; whatever happens is in its row, and it never throws. */
  private async run(ctx: Context, ws: Ws, id: number, paths: string[], keepDays: number, who: Writer): Promise<void> {
    const dir = this.dirOf(ws.id, id);
    let moved = false;
    try {
      await ctx.queue.run(ws.slug, async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        // The change log as it is, to put it back with the history
        const rows = this.db.query<ChangeRow, [string]>("SELECT * FROM changes WHERE workspace = ? ORDER BY id").all(ws.slug);
        await writeFile(join(dir, CHANGES), JSON.stringify(rows), { mode: 0o600 });
        this.db.query("UPDATE history_removals SET changes_until = ? WHERE workspace_id = ? AND id = ?").run(rows.at(-1)?.id ?? 0, ws.id, id);
        const outcome = await ctx.repos.removeFromHistory(ws.slug, {
          paths,
          copy: join(dir, BUNDLE),
          marker: (plan) => ({ author: { name: who.user.name || who.user.email, email: who.user.email }, message: markerMessage(paths, plan), trailers: writerTrailers(who) }),
          ready: (r) => this.saveRewrite(ws, id, paths, r),
          moved: async (r) => {
            moved = true;
            this.followRewrite(ctx, ws, id, paths, r, markerWriter(who));
            await indexHistory(ctx, ws.slug);
          },
        });
        await this.keepCopy(ws, id, keepDays, outcome.before, outcome.after);
      });
      const r = this.row(ws.id, id)!;
      await this.announceCommit(ctx, ws, r.new_head!, who, `Remove ${named(paths, JSON.parse(r.sample), JSON.parse(r.missing))} from the history`);
      this.announce(ctx, ws, id, "done", paths);
    } catch (e) {
      const reason = e instanceof NoRoomError
        ? `there isn't room on the disk for the copy and the new history: it needs ${formatBytes(e.need)} free, and there are ${formatBytes(e.free)}.`
        : e instanceof RepoBusyError
          ? `another process was packing the repository (${e.holder}); try again once it ends.`
          : (e as Error).message;
      // Main moved (before the job could say so, too): the new history stands, and what follows it is finished now,
      // or by the hourly sweep
      const r = this.row(ws.id, id);
      if (moved || (r?.new_head && (await ctx.repos.head(ws.slug).catch(() => null)) === r.new_head)) {
        console.error(`removal ${id} of ${ws.slug}: the history is rewritten, but not all that follows it is done: ${reason}`);
        this.db.query("UPDATE history_removals SET error = ? WHERE workspace_id = ? AND id = ?").run(`Not finished yet: ${reason}`, ws.id, id);
        try {
          await ctx.queue.run(ws.slug, () => this.finishOrUndo(ctx, ws, this.row(ws.id, id)!));
        } catch (again) {
          console.error(`removal ${id} of ${ws.slug}: it is tried again in an hour: ${(again as Error).message}`);
        }
        return;
      }
      console.error(`removal ${id} of ${ws.slug} failed, nothing changed: ${reason}`);
      await this.fail(ctx, ws, id, reason);
      this.announce(ctx, ws, id, "failed", paths);
    }
  }

  /**
   * Before main moves: what each old commit is now, the contents that went, and the numbers as the job read them (a
   * write queued before it may have come after the plan the call answered with). If this fails, nothing changes.
   */
  private saveRewrite(ws: Ws, id: number, paths: string[], r: HistoryRewrite) {
    this.db.transaction(() => {
      const map = this.db.query("INSERT INTO history_map (workspace_id, old_id, new_id, kept, removal) VALUES (?, ?, ?, ?, ?)");
      for (const m of r.map) map.run(ws.id, m.old, m.new, m.kept ? 1 : 0, id);
      const blob = this.db.query("INSERT OR IGNORE INTO removed_blobs (workspace_id, hash, removal) VALUES (?, ?, ?)");
      for (const hash of r.blobs.keys()) blob.run(ws.id, hash, id);
      this.db
        .query("UPDATE history_removals SET old_head = ?, new_head = ?, missing = ?, sample = ?, files = ?, versions = ?, bytes = ?, commits = ?, dropped = ?, total = ? WHERE workspace_id = ? AND id = ?")
        .run(r.oldHead, r.newHead, JSON.stringify(r.missing), JSON.stringify(sampleOf(paths, r.files)), r.files.length, r.versions, r.bytes, r.commits, r.dropped, r.total, ws.id, id);
    })();
  }

  /**
   * Main moved: each row of the change log follows its commit (without the paths taken out), the rows of commits that
   * went go, and the removal's own commit gets its row. One transaction with the status, so a server that stops
   * before it does it again.
   */
  private followRewrite(ctx: Context, ws: Ws, id: number, paths: string[], r: { tip: string; newHead: string; map: RewrittenCommit[] }, who: MarkerWriter) {
    const under = matcher(paths);
    const byOld = new Map(r.map.map((m) => [m.old, m]));
    this.db.transaction(() => {
      const rows = this.db.query<ChangeRow, [string]>("SELECT id, commit_id, parent, paths FROM changes WHERE workspace = ?").all(ws.slug);
      const drop = this.db.query("DELETE FROM changes WHERE id = ?");
      const update = this.db.query("UPDATE changes SET commit_id = ?, parent = ?, paths = ? WHERE id = ?");
      for (const row of rows) {
        const m = byOld.get(row.commit_id);
        if (!m) continue;
        if (!m.kept || m.new === null) {
          drop.run(row.id);
          continue;
        }
        const parent = row.parent === null ? null : byOld.has(row.parent) ? byOld.get(row.parent)!.new : row.parent;
        const kept = (JSON.parse(row.paths) as unknown[]).filter((c) => !(c && typeof c === "object" && typeof (c as { path?: unknown }).path === "string" && under((c as { path: string }).path) !== null));
        update.run(m.new, parent, JSON.stringify(kept), row.id);
      }
      if (!ctx.audit.hasChange(ws.slug, r.newHead)) ctx.audit.recordChange({ workspace: ws.slug, commit: r.newHead, parent: r.tip, ...who, paths: [] });
      this.db.query("UPDATE history_removals SET status = 'freeing' WHERE workspace_id = ? AND id = ?").run(ws.id, id);
    })();
  }

  /** Done: how long the copy stays (0 days: it goes now), and what the repository takes now. */
  private async keepCopy(ws: Ws, id: number, keepDays: number, before: number, after: number) {
    const dir = this.dirOf(ws.id, id);
    let bytes: number | null = null;
    let until: string | null = null;
    if (keepDays > 0) {
      bytes = (await stat(join(dir, BUNDLE))).size;
      until = new Date(Date.now() + keepDays * 86_400_000).toISOString();
    } else {
      await rm(dir, { recursive: true, force: true });
    }
    this.db
      .query("UPDATE history_removals SET status = 'done', disk_before = ?, disk_after = ?, copy_bytes = ?, copy_until = ?, error = NULL, finished_at = ? WHERE workspace_id = ? AND id = ?")
      .run(before, after, bytes, until, now(), ws.id, id);
  }

  /** Nothing changed: its rows of the map and the contents go, and its copy. */
  private async fail(ctx: Context, ws: Ws, id: number, reason: string) {
    this.db.transaction(() => {
      this.db.query("DELETE FROM history_map WHERE workspace_id = ? AND removal = ?").run(ws.id, id);
      this.db.query("DELETE FROM removed_blobs WHERE workspace_id = ? AND removal = ?").run(ws.id, id);
      this.db.query("UPDATE history_removals SET status = 'failed', error = ?, finished_at = ?, copy_bytes = NULL, copy_until = NULL WHERE workspace_id = ? AND id = ?").run(reason, now(), ws.id, id);
    })();
    await ctx.repos.dropRewriteRefs(ws.slug).catch(() => {});
    await rm(this.dirOf(ws.id, id), { recursive: true, force: true });
  }

  // --- putting one back ---

  /** Puts back what a removal took out, from its copy: only the last one of the workspace, while its copy is there. */
  async undo(ctx: Context, ws: Ws, id: number, who: Writer): Promise<{ removal: HistoryRemoval; finished: boolean }> {
    const r = this.row(ws.id, id);
    if (!r) throw notFound(`"${ws.slug}" has no removal ${id}.`, `List them with \`fontego admin history removals ${ws.slug}\`.`);
    const last = this.last(ws.id)!;
    if (last.id !== id) throw new ApiError(409, "not_last", `Only the last removal of "${ws.slug}" can be undone, and ${last.id} came after ${id}.`, `Undo ${last.id} first, if it can be: fontego admin history removals ${ws.slug}`);
    if (r.status !== "done") throw new ApiError(409, "not_done", `Removal ${id} of "${ws.slug}" is ${r.status}: only one that is done can be undone.`);
    if (r.copy_bytes === null) throw new ApiError(409, "no_copy", `The copy from before removal ${id} of "${ws.slug}" is gone, so it can't be undone.`);
    this.reserve(ws.slug);
    this.busy.set(ws.slug, id);
    const paths = JSON.parse(r.paths) as string[];
    this.announce(ctx, ws, id, "undoing", paths);
    const job = this.runUndo(ctx, ws, r, who).finally(() => this.busy.delete(ws.slug));
    const finished = await within(job, this.waitMs);
    return { removal: this.get(ctx, ws, id), finished };
  }

  private async runUndo(ctx: Context, ws: Ws, r: Row, who: Writer): Promise<void> {
    const dir = this.dirOf(ws.id, r.id);
    const paths = JSON.parse(r.paths) as string[];
    try {
      await ctx.queue.run(ws.slug, async () => {
        const back = await ctx.repos.putBack(ws.slug, {
          copy: join(dir, BUNDLE),
          oldHead: r.old_head,
          marker: r.new_head!,
          putBack: {
            author: { name: who.user.name || who.user.email, email: who.user.email },
            message: `Put ${named(paths, JSON.parse(r.sample), JSON.parse(r.missing))} back in the history\n\nUndoes removal ${r.id}: every commit has them again as before, with what was written since on top.`,
            trailers: writerTrailers(who),
          },
          ready: async (b) => {
            await writeFile(join(dir, UNDO), JSON.stringify(b), { mode: 0o600 });
            this.db.query("UPDATE history_removals SET status = 'undoing', undo_head = ? WHERE workspace_id = ? AND id = ?").run(b.newHead, ws.id, r.id);
          },
        });
        await this.followUndo(ctx, ws, r, back, markerWriter(who));
      });
      const done = this.row(ws.id, r.id)!;
      await this.announceCommit(ctx, ws, done.undo_head!, who, `Put ${named(paths, JSON.parse(r.sample), JSON.parse(r.missing))} back in the history`);
      this.announce(ctx, ws, r.id, "undone", paths);
    } catch (e) {
      const reason = e instanceof NoRoomError ? `there isn't room on the disk for the copy: it needs ${formatBytes(e.need)} free, and there are ${formatBytes(e.free)}.` : (e as Error).message;
      console.error(`undoing removal ${r.id} of ${ws.slug}: ${reason}`);
      const head = await ctx.repos.head(ws.slug).catch(() => null);
      const current = this.row(ws.id, r.id);
      if (current?.status === "undoing" && head === current.undo_head) {
        // Main moved: what is left is the change log, done again when the server starts
        this.db.query("UPDATE history_removals SET error = ? WHERE workspace_id = ? AND id = ?").run(`Put back, but not finished: ${reason}`, ws.id, r.id);
        return;
      }
      this.db.query("UPDATE history_removals SET status = 'done', undo_head = NULL, error = ? WHERE workspace_id = ? AND id = ?").run(`Undoing it failed, and nothing changed: ${reason}`, ws.id, r.id);
      await rm(join(dir, UNDO), { force: true });
      this.announce(ctx, ws, r.id, "done", paths);
    }
  }

  /**
   * Main is the history from the copy: the change log is the copy's again, the rows written since follow their commits
   * (the removal's own goes), and the putting back gets its row; the map of this removal and its contents go.
   */
  private async followUndo(ctx: Context, ws: Ws, r: Row, back: { parent: string; newHead: string; map: RewrittenCommit[] }, who: MarkerWriter) {
    const dir = this.dirOf(ws.id, r.id);
    const before = JSON.parse(await readFile(join(dir, CHANGES), "utf8")) as ChangeRow[];
    const byOld = new Map(back.map.map((m) => [m.old, m.new]));
    const follow = (c: string | null) => (c === null ? null : c === r.new_head ? r.old_head : (byOld.get(c) ?? c));
    this.db.transaction(() => {
      const later = this.db.query<ChangeRow, [string, number]>("SELECT id, commit_id, parent FROM changes WHERE workspace = ? AND id > ?").all(ws.slug, r.changes_until);
      this.db.query("DELETE FROM changes WHERE workspace = ? AND id <= ?").run(ws.slug, r.changes_until);
      for (const row of before) {
        const cols = Object.keys(row);
        this.db.query(`INSERT INTO changes (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...(cols.map((c) => row[c]) as Array<string | number | null>));
      }
      for (const row of later) {
        if (row.commit_id === r.new_head) this.db.query("DELETE FROM changes WHERE id = ?").run(row.id);
        else this.db.query("UPDATE changes SET commit_id = ?, parent = ? WHERE id = ?").run(follow(row.commit_id), follow(row.parent), row.id);
      }
      ctx.audit.recordChange({ workspace: ws.slug, commit: back.newHead, parent: back.parent, ...who, paths: [] });
      this.db.query("DELETE FROM history_map WHERE workspace_id = ? AND removal = ?").run(ws.id, r.id);
      this.db.query("DELETE FROM removed_blobs WHERE workspace_id = ? AND removal = ?").run(ws.id, r.id);
      this.db
        .query("UPDATE history_removals SET status = 'undone', undo_head = ?, undone_by = ?, undone_at = ?, copy_bytes = NULL, copy_until = NULL, error = NULL WHERE workspace_id = ? AND id = ?")
        .run(back.newHead, who.userId, now(), ws.id, r.id);
    })();
    await indexHistory(ctx, ws.slug);
    // Everything it held is in the repository again
    await rm(dir, { recursive: true, force: true });
    ctx.upkeep.wrote(ws.slug);
  }

  /** Drops a removal's copy now: it can't be undone any more. */
  async dropCopy(ctx: Context, ws: Ws, id: number): Promise<HistoryRemoval> {
    const r = this.row(ws.id, id);
    if (!r) throw notFound(`"${ws.slug}" has no removal ${id}.`, `List them with \`fontego admin history removals ${ws.slug}\`.`);
    if (r.status === "running" || r.status === "freeing" || r.status === "undoing") throw new ApiError(409, "history_rewriting", `Removal ${id} of "${ws.slug}" hasn't finished.`, `Wait for it: fontego admin history removals ${ws.slug}`);
    if (r.copy_bytes === null) throw new ApiError(409, "no_copy", `The copy from before removal ${id} of "${ws.slug}" is already gone.`);
    await rm(this.dirOf(ws.id, id), { recursive: true, force: true });
    this.db.query("UPDATE history_removals SET copy_bytes = NULL, copy_until = NULL WHERE workspace_id = ? AND id = ?").run(ws.id, id);
    return this.get(ctx, ws, id);
  }

  /** A workspace deleted for good: its copies go with it. */
  async forgetWorkspace(workspaceId: number) {
    await rm(join(this.dataDir, "removals", String(workspaceId)), { recursive: true, force: true });
  }

  // --- what everyone hears ---

  private announce(ctx: Context, ws: Ws, id: number, status: Exclude<HistoryRemovalStatus, "check">, paths: string[]) {
    notifyLive(() => ctx.live.bus.publish({ type: "history", workspace: ws.slug, removal: id, status, paths }));
  }

  /** The commit on top, as any write's: every copy syncs, and reads its new base. Telling never fails the job. */
  private async announceCommit(ctx: Context, ws: Ws, commit: string, who: Writer, message: string) {
    const c = await ctx.repos.log(ws.slug, { rev: commit, limit: 1 }).then(
      (l) => l[0],
      () => undefined,
    );
    notifyLive(() =>
      ctx.live.bus.publish({
        type: "commit",
        workspace: ws.slug,
        commit,
        parent: c?.parents[0] ?? null,
        author: { name: who.user.name, email: who.user.email },
        client: who.client,
        agent: who.agent,
        message,
        changes: [],
        at: new Date().toISOString(),
      }),
    );
  }

  // --- when the server starts, and every hour ---

  /**
   * Finishes, or undoes, what a server that stopped left halfway: before anything else reads the change log, and with
   * those workspaces' writes held until it is done.
   */
  async recover(ctx: Context): Promise<void> {
    const rows = this.db.query<Row & { slug: string }, []>(
      "SELECT r.*, w.slug FROM history_removals r JOIN workspaces w ON w.id = r.workspace_id WHERE r.status IN ('running', 'freeing', 'undoing')",
    ).all();
    for (const r of rows) this.busy.set(r.slug, r.id);
    for (const r of rows) {
      const ws = { id: r.workspace_id, slug: r.slug };
      try {
        await ctx.queue.run(ws.slug, () => this.finishOrUndo(ctx, ws, r));
      } catch (e) {
        console.error(`removal ${r.id} of ${ws.slug}, left halfway: ${(e as Error).message}; it is tried again in an hour`);
      } finally {
        this.busy.delete(ws.slug);
      }
    }
  }

  private async finishOrUndo(ctx: Context, ws: Ws, r: Row) {
    const head = await ctx.repos.head(ws.slug);
    const paths = JSON.parse(r.paths) as string[];
    if (r.status === "running") {
      if (!r.new_head || head !== r.new_head) {
        await this.fail(ctx, ws, r.id, "The server stopped before the new history was in place; nothing changed.");
        this.announce(ctx, ws, r.id, "failed", paths);
        return;
      }
      const map = this.db.query<{ old_id: string; new_id: string | null; kept: number }, [number, number]>("SELECT old_id, new_id, kept FROM history_map WHERE workspace_id = ? AND removal = ?").all(ws.id, r.id);
      const marker = await this.commitWriter(ctx, ws, r.new_head, r.user_id);
      this.followRewrite(ctx, ws, r.id, paths, { tip: marker.parent!, newHead: r.new_head, map: map.map((m) => ({ old: m.old_id, new: m.new_id, kept: m.kept === 1 })) }, marker.who);
      await indexHistory(ctx, ws.slug);
    }
    if (r.status === "running" || r.status === "freeing") {
      const after = await ctx.repos.forgetUnreachable(ws.slug);
      const copy = await stat(join(this.dirOf(ws.id, r.id), BUNDLE)).catch(() => null);
      this.db
        .query("UPDATE history_removals SET status = 'done', disk_after = ?, copy_bytes = ?, copy_until = ?, error = NULL, finished_at = COALESCE(finished_at, ?) WHERE workspace_id = ? AND id = ?")
        .run(after, copy ? copy.size : null, copy ? new Date(Date.now() + REMOVAL_COPY_DAYS.default * 86_400_000).toISOString() : null, now(), ws.id, r.id);
      this.announce(ctx, ws, r.id, "done", paths);
      return;
    }
    // Undoing: done if main is at the commit that puts it back, else nothing happened
    if (r.undo_head && head === r.undo_head) {
      const back = JSON.parse(await readFile(join(this.dirOf(ws.id, r.id), UNDO), "utf8")) as { parent: string; newHead: string; map: RewrittenCommit[] };
      await this.followUndo(ctx, ws, r, back, (await this.commitWriter(ctx, ws, r.undo_head, r.undone_by ?? r.user_id)).who);
      this.announce(ctx, ws, r.id, "undone", paths);
    } else {
      await ctx.repos.dropRewriteRefs(ws.slug);
      this.db.query("UPDATE history_removals SET status = 'done', undo_head = NULL, error = ? WHERE workspace_id = ? AND id = ?").run("The server stopped before it was put back; nothing changed.", ws.id, r.id);
      await rm(join(this.dirOf(ws.id, r.id), UNDO), { force: true });
      this.announce(ctx, ws, r.id, "done", paths);
    }
  }

  /** Who wrote one of the server's commits, from its ids, and its parent: for a row written after the server started again */
  private async commitWriter(ctx: Context, ws: Ws, commit: string, fallback: number | null): Promise<{ who: MarkerWriter; parent: string | null }> {
    const [c] = await ctx.repos.log(ws.slug, { rev: commit, limit: 1 });
    const w = c ? writerOf(c) : null;
    return {
      parent: c?.parents[0] ?? null,
      who: w ? { userId: w.userId, by: w.by, client: w.client, agent: w.agent } : { userId: fallback ?? 0, by: null, client: "server", agent: null },
    };
  }

  /** Copies past their date go; copies of workspaces that are gone too; a removal or an undo left halfway is finished. */
  async sweep(ctx: Context): Promise<void> {
    const expired = this.db.query<{ workspace_id: number; id: number }, [string]>("SELECT workspace_id, id FROM history_removals WHERE copy_until IS NOT NULL AND copy_until < ?").all(now());
    for (const r of expired) {
      await rm(this.dirOf(r.workspace_id, r.id), { recursive: true, force: true });
      this.db.query("UPDATE history_removals SET copy_bytes = NULL, copy_until = NULL WHERE workspace_id = ? AND id = ?").run(r.workspace_id, r.id);
    }
    const root = join(this.dataDir, "removals");
    const kept = new Set(this.db.query<{ id: number }, []>("SELECT id FROM workspaces").all().map((w) => String(w.id)));
    for (const name of await readdir(root).catch(() => [] as string[])) if (!kept.has(name)) await rm(join(root, name), { recursive: true, force: true });
    // Unfinished, and no job of this server runs it: it stopped halfway (its space not freed, its change log not followed)
    const unfinished = this.db
      .query<Row & { slug: string }, []>("SELECT r.*, w.slug FROM history_removals r JOIN workspaces w ON w.id = r.workspace_id WHERE r.status IN ('running', 'freeing', 'undoing')")
      .all();
    for (const r of unfinished) {
      if (this.busy.has(r.slug)) continue;
      this.busy.set(r.slug, r.id);
      try {
        await ctx.queue.run(r.slug, () => this.finishOrUndo(ctx, { id: r.workspace_id, slug: r.slug }, r));
      } catch (e) {
        console.error(`removal ${r.id} of ${r.slug}: not finished yet: ${(e as Error).message}`);
      } finally {
        this.busy.delete(r.slug);
      }
    }
  }

  start(ctx: Context) {
    void this.sweep(ctx).catch((e) => console.error(`removals: ${(e as Error).message}`));
    this.timer = setInterval(() => void this.sweep(ctx).catch((e) => console.error(`removals: ${(e as Error).message}`)), SWEEP_MS);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** The message of a removal's own commit: what went, in numbers, and every path when they are many. */
export function markerMessage(paths: string[], r: RemovalPlan): string {
  const lines = [`Remove ${named(paths, r.files, r.missing)} from the history`, ""];
  lines.push(`Taken out of every commit: ${r.files.length} file(s), ${r.versions} version(s), ${formatBytes(r.bytes)}.${r.dropped ? ` ${r.dropped} commit(s) that only changed them went.` : ""}`);
  const present = paths.filter((p) => !r.missing.includes(p));
  if (present.length > 3) lines.push("", ...present.map((p) => `- ${p}`));
  return lines.join("\n");
}
