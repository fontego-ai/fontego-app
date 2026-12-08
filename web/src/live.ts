// What happens now, for this browser: one connection to the person's event stream (GET /v1/events) shared by every
// tab, who is in each workspace, and where this tab is.
//
// One connection per browser, not per tab: the tabs pick one with Web Locks, and that one listens and passes every
// event to the others over a BroadcastChannel. So six tabs never use up the six HTTP/1.1 connections a browser opens
// to one site. A tab only takes part while it is seen, or for GRACE_MS after it was hidden; then it lets go, and
// another tab that is seen takes over. Without Web Locks (plain http away from localhost) each tab listens on its own,
// with the same rule.
//
// There is no replay after a cut: every ready, the app compares what it shows with what the server has (resync). A
// tab hidden meanwhile doesn't draw; it catches up the same way when it is seen again.
//
// Where this tab is goes to the server as an announcement (PUT /workspaces/{ws}/presence) when it changes and every
// RENEW_MS while the tab is seen, never per key. Hidden for GRACE_MS, or closed, the tab takes it back.

import type { ConversationEvent } from "../../core/src/conversations.ts";
import type { CommitEvent, FoldersEvent, HistoryEvent, PresenceActivity, PresenceEntry, ReadyEvent } from "../../core/src/types.ts";
import { api } from "./api.ts";

/** Hidden for this long, a tab lets go of the connection and of its presence */
export const GRACE_MS = 2 * 60_000;
/** A seen tab renews where it is this often; the server keeps it for twice as long */
const RENEW_MS = 60_000;
const ANNOUNCE_MINUTES = 2;
/** Events of one burst are drawn together */
const BATCH_MS = 300;
/** Closed by the server because this person has too many streams open: how long before trying again */
const TOO_MANY_WAIT_MS = 5 * 60_000;

/** What the app does with what happens */
export interface LiveHooks {
  /** Each commit, at once: the app corrects what it keeps of that workspace */
  commit(e: CommitEvent): void;
  /** The workspaces this person sees changed: read the list again */
  workspaces(): void;
  /** Connected again, or seen again after being hidden: compare what is shown with the server, and catch up */
  resync(): void;
  /** Who is somewhere changed */
  presence(): void;
  /** This person's own preferences changed elsewhere (another browser, the CLI): read them again */
  preferences(): void;
  /** An account people see changed: the pages that show people read them again */
  people(): void;
  /** The session ended */
  signedOut(): void;
}

/** What changed in a burst: the workspaces with new commits, those commits, and whether the list itself changed */
export interface LiveChange {
  workspaces: Set<string>;
  commits: CommitEvent[];
  /** A workspace came, went, or changed its name, description, category, archived state or the person's role */
  list?: boolean;
  /** An account people see changed, or the connection came back and something may have: People and a person read again */
  people?: boolean;
  /** The workspaces where a conversation started, went on, got a message or was deleted */
  conversations?: Set<string>;
  /** The workspaces where the line of a top folder was set or taken away (every one, after a cut: something may have) */
  folders?: Set<string>;
  /** The workspaces whose history a server admin rewrote (paths taken out of every commit, or put back), or tried to */
  history?: Set<string>;
}

type Message =
  | { kind: "event"; type: string; data: unknown }
  | { kind: "hello" }
  | { kind: "state"; presence: PresenceEntry[] }
  | { kind: "signedOut" };

const tabId = (() => {
  try {
    return crypto.randomUUID();
  } catch {
    return `tab-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  }
})();

let me: number | null = null;
let hooks: LiveHooks | null = null;
let channel: BroadcastChannel | null = null;
/** Aborted when this tab stops wanting the connection (hidden too long, signed out) */
let want: AbortController | null = null;
let leader = false;
let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
/** Something happened while the tab was hidden that only reading again tells (a cut, the list): catch up when seen */
let missed = false;
/** Commits that came while the tab was hidden: drawn when it is seen */
let held: LiveChange | null = null;
const presence = new Map<string, PresenceEntry[]>();

// --- presence, as this tab knows it ---

/** This person themself (their tabs, their CLI): what they do is merged into one entry, whichever source wins */
const mine = (e: PresenceEntry) => e.user.id === me && e.agent === null;

/** Who is in a workspace now, without this person themself (their agents, yes) */
export const hereIn = (slug: string): PresenceEntry[] => (presence.get(slug) ?? []).filter((e) => !mine(e));

/** Everyone around, in every workspace this person reads */
export const hereAll = (): PresenceEntry[] => [...presence.keys()].sort().flatMap(hereIn);

function setPresence(list: PresenceEntry[]) {
  presence.clear();
  for (const e of list) presence.set(e.workspace, [...(presence.get(e.workspace) ?? []), e]);
}

// --- what the open page wants to hear ---

let view: ((c: LiveChange) => void) | null = null;
let batch: LiveChange | null = null;
let batchTimer: ReturnType<typeof setTimeout> | undefined;

/** The open page's way to bring itself up to date; each page sets its own, and leaving it clears it. */
export function setLiveView(fn: ((c: LiveChange) => void) | null) {
  view = fn;
}

/** Tells the open page now, outside a burst (after the app read the list again) */
export function liveChanged(c: LiveChange) {
  if (c.workspaces.size || c.commits.length || c.list || c.people || c.conversations?.size || c.folders?.size) view?.(c);
}

/** What happened goes into the burst being gathered; a hidden tab keeps it for when it is seen */
function later(fill: (c: LiveChange) => void) {
  batch ??= { workspaces: new Set(), commits: [] };
  fill(batch);
  if (batchTimer) return;
  batchTimer = setTimeout(() => {
    batchTimer = undefined;
    const c = batch!;
    batch = null;
    if (!document.hidden) return view?.(c);
    held ??= { workspaces: new Set(), commits: [] };
    for (const w of c.workspaces) held.workspaces.add(w);
    held.commits.push(...c.commits);
    for (const w of c.conversations ?? []) (held.conversations ??= new Set()).add(w);
    for (const w of c.folders ?? []) (held.folders ??= new Set()).add(w);
    for (const w of c.history ?? []) (held.history ??= new Set()).add(w);
  }, BATCH_MS);
}

function queue(e: CommitEvent) {
  later((b) => {
    b.workspaces.add(e.workspace);
    b.commits.push(e);
  });
}

// --- events, from this tab's connection or from the tab that has it ---

function handle(type: string, data: unknown) {
  if (!hooks) return;
  if (type === "ready") {
    setPresence((data as ReadyEvent).presence ?? []);
    if (document.hidden) missed = true;
    else {
      hooks.resync();
      hooks.presence();
    }
  } else if (type === "commit") {
    const e = data as CommitEvent;
    hooks.commit(e);
    queue(e);
  } else if (type === "conversation") {
    later((b) => (b.conversations ??= new Set()).add((data as ConversationEvent).workspace));
  } else if (type === "folders") {
    later((b) => (b.folders ??= new Set()).add((data as FoldersEvent).workspace));
  } else if (type === "history") {
    // Only when it ends: every commit id the page holds changed (or, failed, the list of removals did)
    const e = data as HistoryEvent;
    if (e.status === "done" || e.status === "undone" || e.status === "failed") later((b) => (b.history ??= new Set()).add(e.workspace));
  } else if (type === "presence") {
    const p = data as { workspace: string; here: PresenceEntry[] };
    if (p.here.length) presence.set(p.workspace, p.here);
    else presence.delete(p.workspace);
    if (!document.hidden) hooks.presence(); // a hidden tab paints when it is seen again
  } else if (type === "workspaces") {
    if (document.hidden) missed = true;
    else hooks.workspaces();
  } else if (type === "preferences" || type === "people") {
    // A hidden tab reads everything again when it is seen (resync), as after a cut
    if (document.hidden) missed = true;
    else if (type === "preferences") hooks.preferences();
    else hooks.people();
  }
}

function post(m: Message) {
  try {
    channel?.postMessage(m);
  } catch {
    // the channel closed
  }
}

function onMessage(ev: MessageEvent<Message>) {
  const m = ev.data;
  if (m.kind === "event") handle(m.type, m.data);
  else if (m.kind === "hello" && leader) post({ kind: "state", presence: [...presence.values()].flat() });
  else if (m.kind === "state" && !leader) {
    setPresence(m.presence);
    hooks?.presence();
  } else if (m.kind === "signedOut") hooks?.signedOut();
}

/**
 * Listens until `signal` aborts: connects, reads the stream, and on a cut connects again with a growing wait. A
 * stream silent for two and a half heartbeats is taken as dead (a network that dropped without telling).
 */
async function listen(signal: AbortSignal) {
  let backoff = 1000;
  while (!signal.aborted) {
    const opened = Date.now();
    /** The server closed it for having too many: coming straight back would close another one */
    let tooMany = false;
    const line = new AbortController();
    const stop = () => line.abort();
    signal.addEventListener("abort", stop, { once: true });
    let silent: ReturnType<typeof setTimeout> | undefined;
    let beat = 0;
    const heard = () => {
      if (silent) clearTimeout(silent);
      if (beat) silent = setTimeout(() => line.abort(), beat * 2.5);
    };
    try {
      const res = await fetch("/v1/events", { credentials: "same-origin", headers: { accept: "text/event-stream" }, signal: line.signal });
      if (res.status === 401) {
        post({ kind: "signedOut" });
        hooks?.signedOut();
        return;
      }
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        heard();
        buf += dec.decode(value, { stream: true });
        let sep: number;
        while ((sep = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          const type = /^event: (.*)$/m.exec(block)?.[1];
          const raw = /^data: (.*)$/m.exec(block)?.[1];
          if (!type || raw === undefined) continue;
          const data = JSON.parse(raw) as unknown;
          if (type === "ready") {
            beat = Number((data as ReadyEvent).heartbeat) || 0;
            heard();
          }
          if (type === "closed") {
            tooMany = true;
            continue;
          }
          handle(type, data);
          post({ kind: "event", type, data });
        }
      }
    } catch {
      // cut, dead or refused: connect again below
    } finally {
      if (silent) clearTimeout(silent);
      signal.removeEventListener("abort", stop);
    }
    if (signal.aborted) return;
    // The wait starts over only after a stream that lasted: one cut again and again waits longer each time.
    if (Date.now() - opened > 60_000) backoff = 1000;
    const wait = tooMany ? TOO_MANY_WAIT_MS : backoff * (0.75 + Math.random() / 2);
    await new Promise<void>((r) => {
      const t = setTimeout(r, wait);
      signal.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
    });
    backoff = Math.min(backoff * 2, 30_000);
  }
}

/** This tab wants to hear what happens: it takes the connection when it is its turn, or listens on its own. */
function wantConnection() {
  if (want || me === null) return;
  const mineNow = new AbortController();
  want = mineNow;
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks?.request) {
    void listen(mineNow.signal);
    return;
  }
  locks
    .request(`fontego-live:${me}`, { signal: mineNow.signal }, async () => {
      leader = true;
      try {
        await listen(mineNow.signal);
      } finally {
        leader = false;
      }
    })
    .catch(() => {
      // stopped wanting it before its turn came
    });
}

function dropConnection() {
  want?.abort();
  want = null;
}

// --- where this tab is ---

let place: { slug: string; activity: PresenceActivity; path: string | null } | null = null;
let announced: string | null = null;
let renewTimer: ReturnType<typeof setInterval> | undefined;

function announce() {
  if (!place || document.hidden || me === null) return;
  const { slug, activity, path } = place;
  announced = slug;
  void api.presence.announce(slug, { tab: tabId, activity, ...(path ? { path } : {}), minutes: ANNOUNCE_MINUTES }).catch(() => {
    // A notice, not an action: an archived workspace (409) or a lost connection just shows nobody
  });
  if (!renewTimer) renewTimer = setInterval(announce, RENEW_MS);
}

function withdraw(keepalive = false) {
  if (renewTimer) clearInterval(renewTimer);
  renewTimer = undefined;
  if (announced) api.presence.leave(announced, tabId, keepalive);
  announced = null;
}

/** The workspace this tab shows (null: none), and the file open in its editor, if any. */
export function setPlace(slug: string | null, editing: string | null = null) {
  const next = slug ? { slug, activity: (editing ? "editing" : "reading") as PresenceActivity, path: editing } : null;
  if (next && place && next.slug === place.slug && next.activity === place.activity && next.path === place.path) return;
  if (!next) {
    place = null;
    withdraw();
    return;
  }
  place = next;
  announce(); // in another workspace, the server takes it out of the one before
}

/** The file open in the editor of the workspace this tab shows changed (null: closed). */
export function setEditing(slug: string, path: string | null) {
  if (place?.slug === slug) setPlace(slug, path);
}

// --- seen, hidden, closed ---

function onVisibility() {
  if (me === null) return;
  if (document.hidden) {
    if (renewTimer) clearInterval(renewTimer);
    renewTimer = undefined;
    hiddenTimer = setTimeout(() => {
      withdraw();
      dropConnection();
    }, GRACE_MS);
    return;
  }
  if (hiddenTimer) clearTimeout(hiddenTimer);
  hiddenTimer = undefined;
  wantConnection();
  announce();
  if (held) {
    const c = held;
    held = null;
    view?.(c);
  }
  if (missed) {
    missed = false;
    hooks?.resync();
  }
  hooks?.presence();
}

function onPageHide() {
  withdraw(true);
}

function onPageShow(e: PageTransitionEvent) {
  // Back from the back-forward cache: as if it had been hidden a long while
  if (e.persisted && me !== null) {
    missed = true;
    onVisibility();
  }
}

/** Signed in: start hearing what happens. */
export function startLive(userId: number, h: LiveHooks) {
  if (me === userId && hooks) {
    hooks = h;
    return;
  }
  stopLive();
  me = userId;
  hooks = h;
  try {
    channel = new BroadcastChannel(`fontego-live:${userId}`);
    channel.onmessage = onMessage;
    post({ kind: "hello" });
  } catch {
    channel = null;
  }
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  if (!document.hidden) wantConnection();
}

/** Signed out: stop, and take this tab's presence back. */
export function stopLive() {
  withdraw();
  place = null;
  dropConnection();
  if (hiddenTimer) clearTimeout(hiddenTimer);
  if (batchTimer) clearTimeout(batchTimer);
  hiddenTimer = batchTimer = undefined;
  batch = held = null;
  channel?.close();
  channel = null;
  document.removeEventListener("visibilitychange", onVisibility);
  window.removeEventListener("pagehide", onPageHide);
  window.removeEventListener("pageshow", onPageShow);
  presence.clear();
  me = null;
  hooks = null;
  view = null;
  missed = false;
}
