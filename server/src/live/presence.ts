// Who is in each workspace now. A notice, never a lock (plan §7.2). Three things count as being there:
//
// - a tab of a client (the web app) open in a workspace, which announces itself with its own id and renews itself
//   while it is seen: reading, or editing a file;
// - someone, or their agent, who just wrote: working, in what they touched, for WORKING_MS after the last write;
// - someone who says so from the CLI (`fontego here`): working (or another activity) for the minutes they give.
//
// A synced folder kept by `fontego watch` doesn't count by being open: what it uploads does, as writes. Each entry
// fades by itself; a sweep every SWEEP_MS, only while there are entries, drops the ones that ended, checks again that
// each person still reads the workspace and that their credential still works, and publishes the list of every
// workspace that changed. Only a change in what people see is published, not a renewal.
//
// People show once per agent, with what they do most (editing > working > reading), named by their account as it is
// today. Everything lives in this process's memory: the server is one node (plan §12 says what several would need).

import { normalizePrefix, type PresenceActivity, type PresenceEntry } from "@fontego/core";
import type { Credential } from "@fontego/core";
import type { Principal } from "../identity.ts";
import type { LiveBus } from "./bus.ts";

/** How long someone shows as working after their last write */
export const WORKING_MS = 10 * 60_000;
export const SWEEP_MS = 15_000;
/** Entries per person, across workspaces; past it, their oldest goes */
export const MAX_SPOTS_PER_PERSON = 32;

/**
 * What someone does most, when several sources say something: a file open in an editor now says more than what their
 * writes showed in the last minutes, and both say more than reading.
 */
const STRENGTH: Record<PresenceActivity, number> = { editing: 3, working: 2, reading: 1 };

/** What presence needs from the rest of the server, asked when lists are made */
export interface PresenceAccess {
  /** Who can read a workspace now; null if there is no such workspace, or it is archived (nobody is in one) */
  readers(slug: string): Set<number> | null;
  /** Whether a credential still works */
  isOpen(principal: Principal): boolean;
  /** An account as it is now, with its photo; null when it is gone or disabled */
  person(id: number): PresenceEntry["user"] | null;
  /** Whether a principal's credential reaches a workspace: a session, always; a token, within its scope */
  reaches(principal: Principal, slug: string): boolean;
}

type Via = PresenceEntry["via"];

/** One source of presence. Several of one person and agent collapse into one entry. */
interface Spot {
  key: string;
  workspace: string;
  principal: Principal;
  agent: string | null;
  activity: PresenceActivity;
  path: string | null;
  via: Via;
  since: number;
  until: number;
}

/** What a commit's client says about where it came from */
export const viaOfClient = (client: string): Via => (client === "web" ? "web" : client === "fontego" ? "cli" : "api");
/** Where a write came from: the MCP is the person's agent on their machine with its session, or a script's token */
const viaOfWrite = (client: string, me: Principal): Via => (client === "mcp" ? (me.scope === null ? "cli" : "api") : viaOfClient(client));
/** What an announcement's credential says: a browser's session is the web; a connected app, the API; anything else, the CLI or a script */
const viaOf = (p: Principal): Via => (p.credential.type === "session" && p.credential.kind === "web" ? "web" : p.credential.type === "app" ? "api" : "cli");

/** "working in clients/harbor-cafe/", "reading in the web", "editing notes.md in the web" */
export function doingText(activity: PresenceActivity, path: string | null, via: Via): string {
  const where = via === "web" && activity !== "working" ? " in the web" : "";
  if (activity === "working") return path ? `working in ${path}` : "working here";
  if (activity === "editing") return path ? `editing ${path}${where}` : `editing${where}`;
  return path ? `reading ${path}${where}` : `reading${where}`;
}

/** Where a write happened: the file, the folder the files share (ending in /), or null for the whole workspace. */
export function placeOf(paths: string[]): string | null {
  if (paths.length === 0) return null;
  if (new Set(paths).size === 1) return paths[0]!;
  const split = paths.map((p) => p.split("/").slice(0, -1));
  const common: string[] = [];
  for (let i = 0; ; i++) {
    const seg = split[0]![i];
    if (seg === undefined || split.some((s) => s[i] !== seg)) break;
    common.push(seg);
  }
  return common.length ? `${common.join("/")}/` : null;
}

/** A path as someone gave it: normalized, a folder keeps its trailing slash. Throws PathError. */
export function cleanPlace(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === "" || raw.trim() === "/") return null;
  const folder = raw.endsWith("/");
  const p = normalizePrefix(raw);
  return p ? (folder ? `${p}/` : p) : null;
}

export class Presence {
  private readonly spots = new Map<string, Spot>();
  /** What was last published for each workspace, without when entries fade: a renewal publishes nothing */
  private readonly published = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly bus: LiveBus,
    private readonly access: PresenceAccess,
    private readonly now: () => number = Date.now,
  ) {}

  /** A tab or the CLI says where it is. Returns the caller's entry. */
  announce(
    workspace: string,
    me: Principal,
    o: { activity: PresenceActivity; path: string | null; tab?: string; minutes: number; agent: string | null },
  ): PresenceEntry {
    const t = this.now();
    // A tab is in one workspace at a time; without one, the announcement is this credential's and agent's.
    const key = o.tab ? `tab:${me.user.id}:${o.tab}` : `say:${me.credential.type}:${me.credential.id}:${o.agent ?? ""}`;
    const changed = new Set<string>([workspace]);
    if (o.tab) {
      for (const s of [...this.spots.values()]) {
        if (s.key !== key || s.workspace === workspace) continue;
        this.spots.delete(this.id(s));
        changed.add(s.workspace);
      }
    }
    const old = this.spots.get(`${workspace}\n${key}`);
    const spot: Spot = {
      key,
      workspace,
      principal: me,
      agent: o.tab ? null : o.agent,
      activity: o.activity,
      path: o.path,
      via: viaOf(me),
      since: old && old.until > t && old.activity === o.activity && old.path === o.path ? old.since : t,
      until: t + o.minutes * 60_000,
    };
    this.put(spot);
    this.publish(changed);
    return this.entry(spot, this.access.person(me.user.id) ?? { ...me.user, photoUrl: null });
  }

  /** Someone wrote: they are working in what they touched, for a while. */
  wrote(workspace: string, me: Principal, o: { agent: string | null; client: string; paths: string[] }) {
    const t = this.now();
    const key = `wrote:${me.user.id}:${o.agent ?? ""}`;
    const old = this.spots.get(`${workspace}\n${key}`);
    this.put({
      key,
      workspace,
      principal: me,
      agent: o.agent,
      activity: "working",
      path: placeOf(o.paths),
      via: viaOfWrite(o.client, me),
      // A streak of writes is one stretch of work
      since: old && old.until > t ? old.since : t,
      until: t + WORKING_MS,
    });
    this.publish(new Set([workspace]));
  }

  /**
   * Withdraws an announcement: a tab's, or (without one) this credential's and agent's, with what its writes left.
   * True if there was something.
   */
  clear(workspace: string, me: Principal, o: { tab?: string; agent: string | null }): boolean {
    const keys = o.tab ? [`tab:${me.user.id}:${o.tab}`] : [`say:${me.credential.type}:${me.credential.id}:${o.agent ?? ""}`];
    let found = false;
    for (const s of [...this.spots.values()]) {
      if (s.workspace !== workspace) continue;
      const theirs = keys.includes(s.key) || (!o.tab && s.key === `wrote:${me.user.id}:${o.agent ?? ""}` && s.principal.credential.id === me.credential.id && s.principal.credential.type === me.credential.type);
      if (theirs) {
        this.spots.delete(this.id(s));
        found = true;
      }
    }
    if (found) this.publish(new Set([workspace]));
    this.idle();
    return found;
  }

  /** Who is in a workspace now, for whoever reads it (the caller has checked that). */
  in(workspace: string): PresenceEntry[] {
    return this.view(workspace);
  }

  /** Who is around in every workspace someone reads through this credential (a token: within its scope). */
  visibleTo(me: Principal): PresenceEntry[] {
    const workspaces = [...new Set([...this.spots.values()].map((s) => s.workspace))].sort();
    return workspaces.flatMap((w) => {
      const readers = this.access.readers(w);
      return readers?.has(me.user.id) && this.access.reaches(me, w) ? this.view(w, readers) : [];
    });
  }

  /**
   * Something changed in who reads a workspace, or it went (removed members, archived, deleted): its list again, now,
   * without waiting for the sweep.
   */
  recheck(workspace: string) {
    this.publish(new Set([workspace]));
    this.idle();
  }

  /** Drops what ended, and publishes the workspaces whose list changed. Runs by itself every SWEEP_MS. */
  sweep() {
    const t = this.now();
    const touched = new Set<string>();
    for (const s of [...this.spots.values()]) {
      if (s.until <= t) {
        this.spots.delete(this.id(s));
        touched.add(s.workspace);
      }
    }
    // Every workspace with someone: who reads it, credentials and names may have changed.
    for (const s of this.spots.values()) touched.add(s.workspace);
    this.publish(touched);
    this.idle();
  }

  /** Stops the sweep, when the server stops. */
  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  get size() {
    return this.spots.size;
  }

  private id(s: Spot) {
    return `${s.workspace}\n${s.key}`;
  }

  private put(spot: Spot) {
    this.spots.delete(this.id(spot)); // so the newest goes last
    this.spots.set(this.id(spot), spot);
    const mine = [...this.spots.values()].filter((s) => s.principal.user.id === spot.principal.user.id);
    for (const old of mine.slice(0, Math.max(0, mine.length - MAX_SPOTS_PER_PERSON))) {
      this.spots.delete(this.id(old));
      this.publish(new Set([old.workspace]));
    }
    if (!this.timer) {
      this.timer = setInterval(() => {
        try {
          this.sweep();
        } catch (e) {
          console.error(`presence: ${(e as Error).message}`);
        }
      }, SWEEP_MS);
      this.timer.unref?.();
    }
  }

  /** No entries left: the sweep stops until there are. */
  private idle() {
    if (this.spots.size === 0) this.close();
  }

  /**
   * The list of a workspace: its live entries whose person still reads it and whose credential still works, one per
   * person and agent. Only publishing (`prune`) drops the entries that no longer hold, so whoever is told the list
   * also hears when someone leaves it; reading it changes nothing.
   */
  private view(workspace: string, readers = this.access.readers(workspace), prune = false): PresenceEntry[] {
    const t = this.now();
    const open = new Map<string, boolean>();
    const groups = new Map<string, Spot[]>();
    for (const s of [...this.spots.values()]) {
      if (s.workspace !== workspace) continue;
      const cred: Credential = s.principal.credential;
      const ck = `${cred.type}:${cred.id}`;
      if (!open.has(ck)) open.set(ck, this.access.isOpen(s.principal));
      if (s.until <= t || !readers?.has(s.principal.user.id) || !open.get(ck)) {
        if (prune) this.spots.delete(this.id(s));
        continue;
      }
      const g = `${s.principal.user.id}\n${s.agent ?? ""}`;
      groups.set(g, [...(groups.get(g) ?? []), s]);
    }
    const people = new Map<number, PresenceEntry["user"] | null>();
    const out: PresenceEntry[] = [];
    for (const list of groups.values()) {
      const best = list.reduce((a, b) => (STRENGTH[b.activity] > STRENGTH[a.activity] || (b.activity === a.activity && b.since > a.since) ? b : a));
      const userId = best.principal.user.id;
      if (!people.has(userId)) people.set(userId, this.access.person(userId));
      const who = people.get(userId);
      if (!who) continue;
      out.push({ ...this.entry(best, who), until: new Date(Math.max(...list.map((s) => s.until))).toISOString() });
    }
    // The busiest first; among equals, who came first, so a list doesn't reshuffle when someone arrives.
    return out.sort((a, b) => STRENGTH[b.activity] - STRENGTH[a.activity] || a.since.localeCompare(b.since) || a.user.id - b.user.id || (a.agent ?? "").localeCompare(b.agent ?? ""));
  }

  private entry(s: Spot, who: PresenceEntry["user"]): PresenceEntry {
    return {
      workspace: s.workspace,
      user: { id: who.id, name: who.name, email: who.email, photoUrl: who.photoUrl },
      agent: s.agent,
      activity: s.activity,
      path: s.path,
      via: s.via,
      doing: doingText(s.activity, s.path, s.via),
      since: new Date(s.since).toISOString(),
      until: new Date(s.until).toISOString(),
    };
  }

  /** Publishes the list of each workspace that changed in what people see. */
  private publish(workspaces: Set<string>) {
    for (const w of workspaces) {
      const here = this.view(w, undefined, true);
      const seen = JSON.stringify(here.map(({ until: _, ...rest }) => rest));
      if (this.published.get(w) === seen) continue;
      if (here.length) this.published.set(w, seen);
      else if (!this.published.has(w)) continue; // nobody before, nobody now
      else this.published.delete(w);
      this.bus.publish({ type: "presence", workspace: w, here });
    }
  }
}
