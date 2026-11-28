// What each person chooses for themselves in this browser: the workspaces pinned in the sidebar, and whether the files
// show as a grid of folders or as a tree. Kept per account, so two people sharing a browser don't share them.

export type ExplorerMode = "grid" | "tree";

let user = "";
export const setPrefsUser = (id: number | null) => (user = id === null ? "" : String(id));

function read<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`fontego-${key}-${user}`);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(`fontego-${key}-${user}`, JSON.stringify(value));
  } catch {
    // no storage (a private window): the choice lasts until the page reloads
  }
}

let pinnedCache: { user: string; list: string[] } | null = null;

export function pinned(): string[] {
  if (pinnedCache?.user !== user) {
    const list = read<unknown>("pinned", []);
    pinnedCache = { user, list: Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [] };
  }
  return pinnedCache.list;
}

export function togglePin(slug: string) {
  const list = pinned();
  const next = list.includes(slug) ? list.filter((s) => s !== slug) : [...list, slug];
  pinnedCache = { user, list: next };
  write("pinned", next);
}

let modeCache: { user: string; mode: ExplorerMode } | null = null;

/** The grid the first time; then what the person chose last */
export function explorerMode(): ExplorerMode {
  if (modeCache?.user !== user) modeCache = { user, mode: read<unknown>("explorer", "grid") === "tree" ? "tree" : "grid" };
  return modeCache.mode;
}

export function setExplorerMode(mode: ExplorerMode) {
  modeCache = { user, mode };
  write("explorer", mode);
}
