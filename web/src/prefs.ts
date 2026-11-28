// What each person chooses for themselves: the workspaces pinned in the sidebar, and whether a workspace's files show
// as a grid of folders or as a tree. The API keeps them with the account (/v1/me/preferences, the same as `fontego
// preferences`), so they follow the person to any browser.
//
// Before, this browser kept them, per account. The first time someone signs in here, each choice the browser kept
// goes up once, if the API has none for it; then the browser forgets it, and from then on the API decides.
//
// A change shows at once; if the API refuses it, it goes back, and the caller says why.

import type { FilesView } from "../../core/src/preferences.ts";
import type { PreferenceEntry } from "../../core/src/types.ts";
import { api } from "./api.ts";

interface Prefs {
  pinned: string[];
  filesView: FilesView;
}

const DEFAULTS: Prefs = { pinned: [], filesView: "grid" };
/** As many as core's MAX_PINNED (the server checks it too) */
const MAX_PINNED = 50;
let current: Prefs = { ...DEFAULTS };
/** Bumped on every change made here, so an answer asked for before it doesn't undo it */
let changes = 0;
/** Changes sent and not answered yet: an answer read meanwhile may not have them */
let pending = 0;

export const pinned = (): string[] => current.pinned;
export const filesView = (): FilesView => current.filesView;

/** Signing out, or in as someone else: back to the defaults until the next person's come. */
export function forgetPrefs() {
  current = { ...DEFAULTS };
  changes++;
}

function take(entries: PreferenceEntry[]) {
  const next = { ...current };
  for (const e of entries) {
    if (e.key === "pinned") next.pinned = e.value;
    else if (e.key === "filesView") next.filesView = e.value;
  }
  current = next;
}

// --- what this browser kept before the API did ---

const oldKey = (what: "pinned" | "explorer", user: number) => `fontego-${what}-${user}`;

function readOld(key: string): unknown {
  try {
    const v = localStorage.getItem(key);
    return v === null ? undefined : (JSON.parse(v) as unknown);
  } catch {
    return undefined; // no storage, or something that isn't JSON
  }
}

function dropOld(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    // no storage: nothing to drop
  }
}

/**
 * Takes up what this browser kept for this person, for each preference the API has none of: the pins only of
 * workspaces they still see, and as many as the API takes. The browser forgets each one once the API has it (or had
 * its own); one that fails to go up stays here for next time, and doesn't hold back the other.
 */
async function bringUp(user: number, entries: PreferenceEntry[], visible: Set<string>) {
  const isSet = (key: PreferenceEntry["key"]) => entries.some((e) => e.key === key && e.set);
  const once = async (key: string, send: (old: unknown) => Promise<PreferenceEntry | null>) => {
    const old = readOld(key);
    if (old === undefined) return;
    try {
      const entry = await send(old);
      if (entry) take([entry]);
      dropOld(key);
    } catch {
      // The API didn't take it now: it stays in this browser, to go up the next time.
    }
  };
  await once(oldKey("pinned", user), async (pins) => {
    const mine = Array.isArray(pins) ? [...new Set(pins.filter((x): x is string => typeof x === "string" && visible.has(x)))].slice(0, MAX_PINNED) : [];
    return !isSet("pinned") && mine.length ? api.setPinned(mine) : null;
  });
  await once(oldKey("explorer", user), async (view) =>
    !isSet("filesView") && (view === "grid" || view === "tree") ? api.setFilesView(view) : null,
  );
}

/**
 * Starts with the person's preferences, as the API gave them once signed in (null when it couldn't: the defaults,
 * so the app still works), and brings up what this browser kept before. `visible`: the workspaces they see now.
 */
export async function usePrefs(user: number, entries: PreferenceEntry[] | null, visible: string[]) {
  changes++;
  current = { ...DEFAULTS };
  if (!entries) return;
  take(entries);
  await bringUp(user, entries, new Set(visible));
}

/** Again, in the background (after a navigation): only if nothing changed here meanwhile, nor was on its way. */
export async function refreshPrefs(signal?: AbortSignal) {
  if (pending) return;
  const asked = changes;
  const entries = await api.preferences(signal);
  if (asked === changes && !pending) take(entries);
}

/** Sends one change, counted while it is on its way. */
async function send<T>(call: () => Promise<T>): Promise<T> {
  pending++;
  try {
    return await call();
  } finally {
    pending--;
  }
}

/**
 * What the API has, once nothing waits for an answer: after a refused change that others followed, what is shown
 * comes back to what is true.
 */
async function settle() {
  if (!pending) await refreshPrefs().catch(() => {});
}

/**
 * Pins (`on`) or unpins a workspace at once. If the API says no, it goes back and this throws, for the caller to say
 * why.
 */
export async function setPin(slug: string, on: boolean): Promise<void> {
  const before = current.pinned;
  current = { ...current, pinned: on ? [...before.filter((s) => s !== slug), slug] : before.filter((s) => s !== slug) };
  const mine = ++changes;
  try {
    const entry = await send(() => (on ? api.pin(slug) : api.unpin(slug)));
    if (mine === changes && entry.key === "pinned") current = { ...current, pinned: entry.value };
  } catch (e) {
    if (mine === changes) current = { ...current, pinned: before };
    else await settle();
    throw e;
  }
}

/** Grid or tree at once; if the API says no, it goes back and this throws. */
export async function setFilesView(view: FilesView): Promise<void> {
  const before = current.filesView;
  current = { ...current, filesView: view };
  const mine = ++changes;
  try {
    await send(() => api.setFilesView(view));
  } catch (e) {
    if (mine === changes) current = { ...current, filesView: before };
    else await settle();
    throw e;
  }
}
