// Keeping every workspace's repository packed, by itself. Each write leaves its objects loose, one file each: without
// this, a busy workspace ends with tens of thousands of them (the first real instance had 32,861 in one repository,
// 2026-12-08), each compressed alone and never against the others, and everything that walks the repository slows.
//
// When: a workspace is looked at a few minutes after it is written to (once, however many writes come meanwhile),
// and every one shortly after the server starts. Looking is `git count-objects`, cheap. It is packed when its loose
// objects pass a limit (a sync of a big folder brings thousands in one write, so commits aren't counted), and packed
// whole again when its packs pile up, or a pack cut short left one of its own. One repository at a time, in the
// background: writes never wait for it (git-disk.ts says why that is safe).

import { formatBytes, type PackAttempt } from "@fontego/core";
import type { ObjectStats, PackMode, PackOutcome, RepoStore } from "./types.ts";

export const UPKEEP_LIMITS = {
  /** Loose objects, or loose bytes, that make a repository worth packing */
  looseObjects: 1000,
  looseBytes: 128 * 1024 * 1024,
  /** Packs that make it worth packing whole again: with a pack per 1,000 loose objects, whole once in 16 */
  packs: 16,
};
export type UpkeepLimits = typeof UPKEEP_LIMITS;

/** "auto": the server's own look, when a limit is passed. "now": whatever is loose. "full": the whole repository. */
export type PackRequest = "auto" | "now" | "full";

const STRENGTH: Record<PackRequest, number> = { auto: 0, now: 1, full: 2 };

/** What a repository needs, asked so: pack what is loose, pack it whole, or nothing. */
export function packNeeded(stats: ObjectStats, how: PackRequest, limits: UpkeepLimits = UPKEEP_LIMITS): PackMode | null {
  if (how === "full" || stats.leftovers > 0 || stats.packed.packs >= limits.packs) return "full";
  if (how === "now") return stats.loose.objects > 0 || stats.garbage.files > 0 ? "loose" : null;
  return stats.loose.objects >= limits.looseObjects || stats.loose.bytes >= limits.looseBytes ? "loose" : null;
}

const bytesOf = (s: ObjectStats) => s.loose.bytes + s.packed.bytes;

/** What a pack did, or why it couldn't, in a line. */
export function packDetail(outcome: PackOutcome): string {
  switch (outcome.status) {
    case "packed": {
      const { before, after } = outcome;
      const what = `${before.loose.objects} loose object(s) (${formatBytes(before.loose.bytes)}) and ${before.packed.packs} pack(s)`;
      const left = after.loose.objects ? `, ${after.loose.objects} loose that nothing reaches yet` : "";
      return `${what} → ${after.packed.packs} pack(s)${left}; ${formatBytes(bytesOf(before))} → ${formatBytes(bytesOf(after))}`;
    }
    case "busy":
      return `another process is packing it (${outcome.holder})`;
    case "no_room":
      return `not enough free disk: it needs ${formatBytes(outcome.need)} and there is ${formatBytes(outcome.free)}`;
    case "missing":
      return "it has no repository";
  }
}

/**
 * Packs one repository as asked, if it needs it. A loose pack that leaves it over the limits still (loose objects
 * nothing reaches, which only a full pack takes) or with too many packs is followed by a full one. Each pack tried is
 * reported as it ends.
 */
export async function packAsAsked(
  repos: RepoStore,
  slug: string,
  how: PackRequest,
  opts: { limits?: UpkeepLimits; signal?: AbortSignal; onPack?: (mode: PackMode) => void } = {},
): Promise<{ stats: ObjectStats | null; attempts: Array<{ mode: PackMode; outcome: PackOutcome }> }> {
  const limits = opts.limits ?? UPKEEP_LIMITS;
  const stats = await repos.objects(slug);
  const attempts: Array<{ mode: PackMode; outcome: PackOutcome }> = [];
  let mode = stats && packNeeded(stats, how, limits);
  while (mode) {
    opts.onPack?.(mode);
    const outcome = await repos.pack(slug, mode, { signal: opts.signal });
    attempts.push({ mode, outcome });
    mode = mode === "loose" && outcome.status === "packed" && packNeeded(outcome.after, "auto", limits) ? "full" : null;
  }
  return { stats, attempts };
}

export interface UpkeepOptions {
  /** How long after a write its workspace is looked at */
  checkAfterMs?: number;
  /** How long after the server starts every workspace is looked at */
  startAfterMs?: number;
  limits?: UpkeepLimits;
}

/** What the server does with each workspace's repository: its turn, and its last pack. */
export class RepoUpkeep {
  readonly limits: UpkeepLimits;
  private readonly checkAfterMs: number;
  private readonly startAfterMs: number;
  private started = false;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Waiting their turn, in order, each with the strongest way it was asked */
  private readonly queue = new Map<string, PackRequest>();
  private current: { slug: string; stop: AbortController } | null = null;
  private readonly last = new Map<string, PackAttempt>();
  private worker: Promise<void> | null = null;

  constructor(
    private readonly repos: RepoStore,
    /** Every workspace with a repository to keep */
    private readonly slugs: () => string[],
    opts: UpkeepOptions = {},
  ) {
    this.limits = opts.limits ?? UPKEEP_LIMITS;
    this.checkAfterMs = opts.checkAfterMs ?? 5 * 60_000;
    this.startAfterMs = opts.startAfterMs ?? 60_000;
  }

  /** When the server starts serving: every workspace, a little later, and from then on each a while after a write. */
  start() {
    if (this.started) return;
    this.started = true;
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      for (const slug of this.slugs()) this.enqueue(slug, "auto");
    }, this.startAfterMs);
    this.startTimer.unref?.();
  }

  /** Something was written to a workspace: it is looked at in a while, once however many writes come meanwhile. */
  wrote(slug: string) {
    if (!this.started || this.timers.has(slug)) return;
    const timer = setTimeout(() => {
      this.timers.delete(slug);
      this.enqueue(slug, "auto");
    }, this.checkAfterMs);
    timer.unref?.();
    this.timers.set(slug, timer);
  }

  /** A server admin asks for these now: their turn comes after what already waits. */
  request(slugs: string[], how: "now" | "full"): string[] {
    for (const slug of slugs) this.enqueue(slug, how);
    return slugs;
  }

  /** A workspace's turn and its last pack. */
  stateOf(slug: string): { state: "queued" | "packing" | null; last: PackAttempt | null } {
    const state = this.current?.slug === slug ? "packing" : this.queue.has(slug) ? "queued" : null;
    return { state, last: this.last.get(slug) ?? null };
  }

  /** Resolves when nothing waits and nothing is being packed. */
  async idle(): Promise<void> {
    while (this.worker) await this.worker;
  }

  /** Stops it all: what waits is dropped and a pack under way is stopped. */
  stop() {
    this.started = false;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.queue.clear();
    this.current?.stop.abort();
  }

  private enqueue(slug: string, how: PackRequest) {
    const had = this.queue.get(slug);
    this.queue.set(slug, had && STRENGTH[had] > STRENGTH[how] ? had : how);
    this.worker ??= this.drain().finally(() => {
      this.worker = null;
    });
  }

  private async drain() {
    for (let next = this.queue.entries().next(); !next.done; next = this.queue.entries().next()) {
      const [slug, how] = next.value;
      this.queue.delete(slug);
      await this.look(slug, how);
    }
  }

  private async look(slug: string, how: PackRequest) {
    const stop = new AbortController();
    this.current = { slug, stop };
    const trying: { mode: PackMode } = { mode: "loose" };
    const started = Date.now();
    try {
      const { attempts } = await packAsAsked(this.repos, slug, how, { limits: this.limits, signal: stop.signal, onPack: (m) => (trying.mode = m) });
      for (const { mode, outcome } of attempts) {
        if (outcome.status === "missing") {
          this.last.delete(slug);
          continue;
        }
        const detail = packDetail(outcome);
        const seconds = outcome.status === "packed" ? outcome.seconds : 0;
        this.last.set(slug, { at: new Date().toISOString(), mode, status: outcome.status, seconds, detail });
        const line = `repository of ${slug}: ${mode} pack${outcome.status === "packed" ? `, ${detail}, in ${seconds} s` : ` not done: ${detail}`}`;
        if (outcome.status === "packed") console.log(line);
        else console.warn(line);
      }
    } catch (e) {
      // Stopped on purpose: the server stops, or the workspace is being deleted
      if (stop.signal.aborted || (e as Error).name === "AbortError") return;
      const message = (e as Error).message;
      this.last.set(slug, { at: new Date().toISOString(), mode: trying.mode, status: "failed", seconds: Math.round((Date.now() - started) / 1000), detail: message });
      console.error(`repository of ${slug}: packing failed: ${message}`);
    } finally {
      this.current = null;
    }
  }
}
