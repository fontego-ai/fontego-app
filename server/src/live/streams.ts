// The open event streams (Server-Sent Events), of two kinds: a person's (GET /events: the commits of every workspace
// they read, who is in each, and changes in the workspaces they see), and a workspace's (GET /workspaces/{ws}/events,
// its commits and its history rewritten, for `fontego watch`).
//
// Access is checked when each event is delivered, not only when the stream opens: someone taken out of a workspace
// stops getting its events at that very event, and a workspace's stream of someone who can no longer read it closes.
// The credential is checked too (the session still open, the token not revoked, the person not disabled), at each
// delivery and at each heartbeat, so a closed session loses its stream within a heartbeat and gets nothing meanwhile.
// A token's stream gets nothing of a workspace it doesn't reach: no commit, no presence, and not its name when the
// workspaces someone sees change (it hears only that something changed, as `workspace: null`, and reads its lists
// again).
//
// Each person has a ceiling of open streams of each kind. Past it, their oldest one closes, not the new one: a line
// left half open (a laptop that went to sleep) never locks anyone out, and nobody can push anyone else's out. The one
// that goes is told why (closed), so a live client waits rather than coming back for another one's place; clients
// also keep their wait growing while their streams don't last. A stream whose client doesn't read is dropped, with
// what waited for it, before it piles up more than MAX_QUEUED_BYTES.

import type { ClosedEvent, LiveEvent, ReadyEvent } from "@fontego/core";
import type { Principal } from "../identity.ts";
import type { Audience, LiveBus } from "./bus.ts";

/** A comment line every so often: proxies such as Cloudflare drop idle connections after ~100 s. */
export const HEARTBEAT_MS = 25_000;
/** Open streams per person, of each kind */
export const STREAM_LIMITS = { person: 8, workspace: 32 } as const;
const MAX_QUEUED_BYTES = 1024 * 1024;
/** More than this waiting when a stream is closed: its client isn't reading, so the last frames go too */
const SLOW_BYTES = 64 * 1024;

export type StreamKind = "person" | "workspace";

/** What the streams need to know about access, asked at every event. */
export interface StreamAccess {
  /** Who can read a workspace now; null when it isn't there */
  readers(slug: string): Set<number> | null;
  /** Whether a principal's credential still works */
  isOpen(principal: Principal): boolean;
  /**
   * Whether a principal's credential reaches a workspace: a session, always (who reads it is `readers`); a token, only
   * one its person is a member of and its scope names
   */
  reaches(principal: Principal, slug: string): boolean;
}

interface Stream {
  id: number;
  kind: StreamKind;
  /** The workspace of a workspace's stream */
  workspace: string | null;
  me: Principal;
  send(frame: string): void;
  close(): void;
  /** Ends it dropping what its client hasn't read, which a plain close would keep until the client reads it */
  drop(): void;
}

export const sseFrame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" };

const credentialKey = (p: Principal) => `${p.credential.type}:${p.credential.id}`;

export class Streams {
  private readonly all = new Set<Stream>();
  private readonly byUser = new Map<number, Set<Stream>>();
  private readonly byWorkspace = new Map<string, Set<Stream>>();
  private next = 1;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly unlisten: () => void;

  constructor(
    bus: LiveBus,
    private readonly access: StreamAccess,
    /** What a person's stream starts with: who is around in the workspaces they read */
    private readonly ready: (me: Principal) => Omit<ReadyEvent, "type" | "heartbeat">,
    private readonly heartbeatMs = HEARTBEAT_MS,
  ) {
    this.unlisten = bus.listen((event, to) => this.deliver(event, to));
  }

  /** A person's stream: ready (with who is around), then every event for them. */
  person(me: Principal): Response {
    return this.open("person", me, null, () => sseFrame("ready", { heartbeat: this.heartbeatMs, ...this.ready(me) }));
  }

  /** A workspace's stream: ready, then its commits. The caller has checked that `me` reads it. */
  workspace(me: Principal, slug: string): Response {
    return this.open("workspace", me, slug, () => sseFrame("ready", { workspace: slug, heartbeat: this.heartbeatMs }));
  }

  /** How many streams are open: of one person, or of everyone */
  count(userId?: number, kind?: StreamKind): number {
    const pool = userId === undefined ? this.all : (this.byUser.get(userId) ?? new Set<Stream>());
    return [...pool].filter((s) => !kind || s.kind === kind).length;
  }

  /** Ends the open streams, of one person or of everyone; their clients connect again (and read what they missed). */
  end(userId?: number) {
    for (const s of [...(userId === undefined ? this.all : (this.byUser.get(userId) ?? []))]) s.close();
  }

  /** Ends every stream and stops listening, when the server stops. */
  close() {
    this.unlisten();
    this.end();
    this.stopTimer();
  }

  /**
   * A stream keeps its own queue and hands it over only when its client asks for more (pull), so the server always
   * knows what waits for whom. Past MAX_QUEUED_BYTES the client isn't reading: the queue goes and the stream ends.
   */
  private open(kind: StreamKind, me: Principal, workspace: string | null, first: () => string): Response {
    const enc = new TextEncoder();
    let queue: Uint8Array[] = [];
    let queued = 0;
    /** Taken out of the registry: nothing more goes in */
    let closed = false;
    /** The client gets what is queued, and then the end */
    let ending = false;
    /** The client went away */
    let cancelled = false;
    let wake: (() => void) | null = null;
    const nudge = () => {
      wake?.();
      wake = null;
    };
    const forget = () => {
      if (closed) return;
      closed = true;
      this.remove(stream);
    };
    const stream: Stream = {
      id: this.next++,
      kind,
      workspace,
      me,
      send: (frame) => {
        if (closed) return;
        const bytes = enc.encode(frame);
        if (queued + bytes.length > MAX_QUEUED_BYTES) return stream.drop();
        queue.push(bytes);
        queued += bytes.length;
        nudge();
      },
      close: () => {
        forget();
        // A client that reads gets the last frames; one that doesn't keeps nothing of them
        if (queued > SLOW_BYTES) stream.drop();
        ending = true;
        nudge();
      },
      drop: () => {
        forget();
        queue = [];
        queued = 0;
        ending = true;
        nudge();
      },
    };
    const body = new ReadableStream<Uint8Array>(
      {
        start: () => {
          this.add(stream);
          stream.send(first());
        },
        pull: async (controller) => {
          while (!queue.length && !ending) await new Promise<void>((r) => (wake = r));
          if (cancelled) return;
          if (queue.length) {
            const all = new Uint8Array(queued);
            let at = 0;
            for (const b of queue) {
              all.set(b, at);
              at += b.length;
            }
            queue = [];
            queued = 0;
            controller.enqueue(all);
          }
          if (ending && !queue.length) controller.close();
        },
        cancel: () => {
          cancelled = true;
          forget();
          queue = [];
          queued = 0;
          ending = true;
          nudge();
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { headers: SSE_HEADERS });
  }

  private add(s: Stream) {
    const mine = this.byUser.get(s.me.user.id) ?? new Set<Stream>();
    this.byUser.set(s.me.user.id, mine);
    // Over the ceiling: this person's oldest stream of the kind makes room (sets keep the order they were added in),
    // and is told why, so its client waits instead of coming straight back for another one's place.
    const same = [...mine].filter((x) => x.kind === s.kind);
    for (const old of same.slice(0, Math.max(0, same.length - STREAM_LIMITS[s.kind] + 1))) {
      const closed: Omit<ClosedEvent, "type"> = {
        reason: "too_many_streams",
        message: `You have more than ${STREAM_LIMITS[s.kind]} ${s.kind === "person" ? "event streams" : "streams of workspaces"} open; this, the oldest, made room for a new one. Close tabs or fontego processes you don't use.`,
      };
      old.send(sseFrame("closed", closed));
      old.close();
    }
    mine.add(s);
    this.all.add(s);
    if (s.workspace !== null) {
      const ws = this.byWorkspace.get(s.workspace) ?? new Set<Stream>();
      this.byWorkspace.set(s.workspace, ws);
      ws.add(s);
    }
    this.startTimer();
  }

  private remove(s: Stream) {
    this.all.delete(s);
    const mine = this.byUser.get(s.me.user.id);
    mine?.delete(s);
    if (mine?.size === 0) this.byUser.delete(s.me.user.id);
    if (s.workspace !== null) {
      const ws = this.byWorkspace.get(s.workspace);
      ws?.delete(s);
      if (ws?.size === 0) this.byWorkspace.delete(s.workspace);
    }
    if (this.all.size === 0) this.stopTimer();
  }

  /**
   * Sends to the streams that may have it now: their person reads the workspace, their credential still works, and
   * it reaches the workspace (a token's scope).
   */
  private deliver(event: LiveEvent, to: Audience) {
    const open = this.credentialCheck();
    const frame = sseFrame(event.type, event);
    const slug = "workspace" in to ? to.workspace : "workspace" in event ? event.workspace : null;
    const reaches = this.scopeCheck(slug);
    // Preferences are read only with a session, never with a token or an app: their change goes to sessions alone
    const takes = (s: Stream) => event.type !== "preferences" || s.me.scope === null;
    if ("everyone" in to) {
      for (const s of [...this.all]) {
        if (s.kind !== "person") continue;
        if (!open(s)) s.close();
        else if (takes(s)) s.send(frame);
      }
      return;
    }
    if ("users" in to) {
      // "Your workspaces changed", for a token that doesn't reach that one (it was taken out, or the workspace is gone,
      // or it never could): that something changed, without the name
      const anonymous = event.type === "workspaces" && event.workspace !== null ? sseFrame("workspaces", { type: "workspaces", workspace: null }) : null;
      for (const userId of new Set(to.users)) {
        for (const s of [...(this.byUser.get(userId) ?? [])]) {
          if (!open(s)) s.close();
          else if (s.kind === "person") {
            if (!takes(s)) continue;
            if (reaches(s)) s.send(frame);
            else if (anonymous) s.send(anonymous);
          }
          // Their workspaces changed: the stream of one they can no longer read ends.
          else if (event.type === "workspaces" && !this.access.readers(s.workspace!)?.has(userId)) s.close();
        }
      }
      return;
    }
    const readers = this.access.readers(to.workspace) ?? new Set<number>();
    // A workspace's own streams only carry its commits, and its history rewritten (removals/).
    if (event.type === "commit" || event.type === "history") {
      for (const s of [...(this.byWorkspace.get(to.workspace) ?? [])]) {
        if (!readers.has(s.me.user.id) || !open(s) || !reaches(s)) s.close();
        else s.send(frame);
      }
    }
    const people = readers.size < this.byUser.size ? [...readers] : [...this.byUser.keys()].filter((id) => readers.has(id));
    for (const userId of people) {
      for (const s of [...(this.byUser.get(userId) ?? [])]) {
        if (s.kind !== "person") continue;
        if (!open(s)) s.close();
        else if (reaches(s)) s.send(frame);
      }
    }
  }

  /**
   * Whether a stream's credential reaches the workspace of one delivery (null: an event of no workspace, for all of
   * them). Only tokens are asked, once per credential.
   */
  private scopeCheck(slug: string | null): (s: Stream) => boolean {
    const seen = new Map<string, boolean>();
    return (s) => {
      if (s.me.scope === null || slug === null) return true;
      const key = credentialKey(s.me);
      let ok = seen.get(key);
      if (ok === undefined) {
        ok = this.access.reaches(s.me, slug);
        seen.set(key, ok);
      }
      return ok;
    };
  }

  /** Whether a stream's credential still works, asked once per credential for the length of one delivery. */
  private credentialCheck(): (s: Stream) => boolean {
    const seen = new Map<string, boolean>();
    return (s) => {
      const key = credentialKey(s.me);
      let ok = seen.get(key);
      if (ok === undefined) {
        ok = this.access.isOpen(s.me);
        seen.set(key, ok);
      }
      return ok;
    };
  }

  /** Every heartbeat: a comment line on each stream, and the same checks as a delivery. */
  heartbeat() {
    const open = this.credentialCheck();
    const readers = new Map<string, Set<number> | null>();
    for (const s of [...this.all]) {
      if (!open(s)) {
        s.close();
        continue;
      }
      if (s.workspace !== null) {
        if (!readers.has(s.workspace)) readers.set(s.workspace, this.access.readers(s.workspace));
        if (!readers.get(s.workspace)?.has(s.me.user.id) || (s.me.scope !== null && !this.access.reaches(s.me, s.workspace))) {
          s.close();
          continue;
        }
      }
      s.send(": ping\n\n");
    }
  }

  private startTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.heartbeat();
      } catch (e) {
        console.error(`live streams: ${(e as Error).message}`);
      }
    }, this.heartbeatMs);
    this.timer.unref?.();
  }

  private stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
