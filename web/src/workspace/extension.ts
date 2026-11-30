// A view an extension adds to a workspace's files (Grid · Tree · its name): its page in a frame that takes the whole
// width of the workspace, and the bridge between the two.
//
// The frame is sandboxed without allow-same-origin, and the server says the same in the page's own policy: the page
// has an origin of its own (opaque), so it can't read the session's cookie, call /v1 as the person, or reach into this
// page. What it reads, it asks this page for over postMessage, and this page reads it through the API with the session
// of whoever is looking: what they may read, never more, and nothing that writes. The server only serves the
// extension's files (server/src/extensions/); it never runs them.
//
// The protocol, version 1 (docs: Self-hosting › Extensions). A request from the frame is
// `{ fontego: 1, id, op, ...args }` and its reply `{ fontego: 1, id, ok: true, value }` or
// `{ fontego: 1, id, ok: false, error }`; only messages from this frame's window count. The operations:
//   hello                     → { api: 1, extension, view, workspace: { slug, name }, role, path, theme }
//   tree                      → { rev, files: [{ path, hash, size }] }: the regular files (no links, no submodules)
//   read { paths }            → { files: [{ path, bytes: ArrayBuffer | null }] }, at most 50 paths a call
//   open { path, line? }      → the page goes to that file, as a click on it in the grid
//   storage.get { key }       → the value kept, or null; storage.set { key, value }; storage.delete { key }
// And what this page tells the frame (no id): `{ fontego: 1, event: "changes", rev, paths }` when the workspace
// changes (no paths: read the tree again), `{ fontego: 1, event: "theme", theme }` and `{ fontego: 1, event: "path",
// path }` when the folder open in the files changes while the view shows.

import { EXTENSION_BRIDGE_VERSION } from "../../../core/src/extensions.ts";
import type { FilesView } from "../../../core/src/preferences.ts";
import type { CommitEvent, ExtensionInfo, ExtensionView } from "../../../core/src/types.ts";
import { api, ApiError } from "../api.ts";
import { h } from "../dom.ts";
import { messageOf } from "../ui.ts";
import type { Node as TreeNode } from "./tree.ts";
import type { WorkspaceContext } from "./views.ts";

/** A view of the files an extension adds, as the switch offers it: `<extension>.<view>`, as preferences keep it */
export interface FilesViewOption {
  key: FilesView;
  extension: ExtensionInfo;
  view: ExtensionView;
}

let listed: Promise<FilesViewOption[]> | null = null;

/** The views of the files the extensions installed with the server add: asked once per page load. */
export function filesViews(): Promise<FilesViewOption[]> {
  listed ??= api.extensions().then(
    (r) =>
      r.extensions.flatMap((extension) =>
        extension.problem ? [] : extension.views.filter((v) => v.where === "files").map((view): FilesViewOption => ({ key: `${extension.id}.${view.id}`, extension, view })),
      ),
    () => {
      // Asked again on the next page: until then, grid and tree
      listed = null;
      return [];
    },
  );
  return listed;
}

/** At most this many paths in one `read` */
export const READ_MAX_PATHS = 50;
/** A file bigger than this is read as null: a view works with what people keep in a workspace, not with archives */
export const READ_MAX_BYTES = 10 * 1024 * 1024;
/** Requests to the API at once, for all the reads of a frame */
const READ_AT_ONCE = 6;
/** A storage key, as the frame names it */
const MAX_KEY = 256;

const dark = () => matchMedia("(prefers-color-scheme: dark)").matches;
const themeNow = (): "light" | "dark" => (dark() ? "dark" : "light");

/** A regular file: no symlink, no submodule */
const isRegular = (n: TreeNode) => n.type === "file" && (n.mode === "100644" || n.mode === "100755");

// --- storage: one IndexedDB of this page, keys `<person>/<extension>/<workspace>/<key>` ---

const DB_NAME = "fontego-extensions";
const STORE = "values";
let db: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB didn't open"));
    req.onblocked = () => reject(new Error("IndexedDB is blocked by another tab"));
  }).catch((e: unknown) => {
    db = null;
    throw e;
  });
  return db;
}

async function store<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const d = await openDb();
  return new Promise<T>((resolve, reject) => {
    const tx = d.transaction(STORE, mode);
    const req = run(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result as T);
    tx.onerror = () => reject(tx.error ?? req.error ?? new Error("IndexedDB failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB stopped"));
  });
}

/** A failure the frame is told about, by its message */
class Refused extends Error {}

/** Runs `work` on each item, at most `n` at a time across every call that shares the gate */
function gate(n: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= n) await new Promise<void>((go) => waiting.push(go));
    running++;
    try {
      return await work();
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
}

/**
 * The paths a burst of commits changed in a workspace, when they lead from the head that was shown to the one now;
 * otherwise (a commit missed, after a cut) none, which tells the frame to read the tree again.
 */
export function changedPaths(commits: CommitEvent[], slug: string, from: string | null, to: string | null): string[] {
  const mine = new Map(commits.filter((e) => e.workspace === slug).map((e) => [e.commit, e]));
  const paths = new Set<string>();
  let at = to;
  while (at !== from) {
    const e = at === null ? undefined : mine.get(at);
    if (!e) return [];
    mine.delete(at!);
    for (const ch of e.changes) paths.add(ch.path);
    at = e.parent;
  }
  return [...paths].sort();
}

export interface ExtensionFrame {
  /** The frame, to put where the view shows; it stays in the page while the view is chosen, also while a file shows */
  el: HTMLElement;
  option: FilesViewOption;
  /** The workspace as it is now (after a change, its new files) */
  update: (c: WorkspaceContext) => void;
  /** The folder open in the files ("" the top), told to the frame when it changes */
  setPath: (path: string) => void;
  /** The workspace changed: what the frame should read again */
  changed: (rev: string | null, paths: string[]) => void;
  /** Leaves: no more messages or events */
  close: () => void;
}

/**
 * The frame of a view and its bridge. `navigate` opens a place of this page, as a link would; `opened` says which line
 * of a file to show once it is open.
 */
export function extensionFrame(
  option: FilesViewOption,
  first: WorkspaceContext,
  path: string,
  navigate: (href: string) => void,
  opened: (path: string, line: number | null) => void,
): ExtensionFrame {
  let c = first;
  let shownPath = path;
  let byPath = new Map(c.tree.files.map((n) => [n.path, n]));
  let closed = false;
  const work = new AbortController();
  const reading = gate(READ_AT_ONCE);
  const frame = h("iframe", {
    class: "extension-frame",
    src: option.view.url,
    sandbox: "allow-scripts allow-downloads",
    title: `${option.view.name} (${option.extension.name})`,
    referrerpolicy: "no-referrer",
  });
  const el = h("div", { class: "extension-view", "data-view": option.key }, frame);
  // Only the page the extension shipped speaks to the bridge. If the frame goes to another document (it navigated
  // itself, which a CSP can't stop), the bridge stops answering and the view says so.
  let loads = 0;
  frame.addEventListener("load", () => {
    if (++loads < 2 || closed) return;
    close();
    el.replaceChildren(h("p", { class: "muted extension-stopped" }, `${option.view.name} went to another page, so it stopped. Reload the page to open it again.`));
  });

  const post = (message: Record<string, unknown>, transfer: Transferable[] = []) => {
    if (closed) return;
    if (!frame.isConnected) return close();
    frame.contentWindow?.postMessage({ fontego: EXTENSION_BRIDGE_VERSION, ...message }, "*", transfer);
  };

  const ns = (key: unknown): string => {
    if (typeof key !== "string" || !key || key.length > MAX_KEY) throw new Refused(`key is a text of 1 to ${MAX_KEY} characters`);
    return `${c.meId}/${option.extension.id}/${c.w.slug}/${key}`;
  };

  const read = async (paths: unknown): Promise<{ value: unknown; transfer: Transferable[] }> => {
    if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string")) throw new Refused("paths is a list of the files' paths");
    if (paths.length > READ_MAX_PATHS) throw new Refused(`at most ${READ_MAX_PATHS} paths in one read`);
    const slug = c.w.slug;
    // As they are at the commit `tree` gave, so the bytes are always those of the hashes it named
    const rev = c.w.head ?? undefined;
    const files = await Promise.all(
      (paths as string[]).map(async (p) => {
        const n = byPath.get(p);
        if (!n || !isRegular(n) || (n.size ?? 0) > READ_MAX_BYTES) return { path: p, bytes: null };
        try {
          const f = await reading(() => api.file(slug, p, work.signal, rev));
          if (f.bytes.byteLength > READ_MAX_BYTES) return { path: p, bytes: null };
          const b = f.bytes;
          return { path: p, bytes: b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? (b.buffer as ArrayBuffer) : (b.slice().buffer as ArrayBuffer) };
        } catch {
          // Gone meanwhile, not allowed, or the API failed: the frame gets nothing for it
          return { path: p, bytes: null };
        }
      }),
    );
    // The bytes are handed over, not copied
    return { value: { files }, transfer: files.flatMap((f) => (f.bytes ? [f.bytes] : [])) };
  };

  const answer = async (m: Record<string, unknown>): Promise<{ value: unknown; transfer?: Transferable[] }> => {
    switch (m.op) {
      case "hello":
        return {
          value: {
            api: EXTENSION_BRIDGE_VERSION,
            extension: option.extension.id,
            view: option.view.id,
            workspace: { slug: c.w.slug, name: c.w.name },
            role: c.w.role ?? "reader",
            path: shownPath,
            theme: themeNow(),
          },
        };
      case "tree":
        return {
          value: {
            rev: c.w.head,
            // By path, code point by code point, as Git and every client sort them
            files: c.tree.files
              .filter(isRegular)
              .map((n) => ({ path: n.path, hash: n.hash ?? "", size: n.size ?? 0 }))
              .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
          },
        };
      case "read":
        return read(m.paths);
      case "open": {
        if (typeof m.path !== "string" || !m.path) throw new Refused("path is a file's path");
        const line = m.line === undefined || m.line === null ? null : m.line;
        if (line !== null && !(typeof line === "number" && Number.isInteger(line) && line > 0)) throw new Refused("line is a number from 1");
        const isFolder = c.tree.folders.has(m.path);
        if (!byPath.has(m.path) && !isFolder) throw new Refused(`there is no ${m.path} in ${c.w.slug}`);
        if (!isFolder) opened(m.path, line);
        navigate(c.href({ path: m.path, search: null }));
        return { value: null };
      }
      case "storage.get": {
        const key = ns(m.key);
        const v = await store<unknown>("readonly", (s) => s.get(key));
        return { value: v === undefined ? null : v };
      }
      case "storage.set": {
        const key = ns(m.key);
        if (!("value" in m) || m.value === undefined) throw new Refused("value is what to keep (storage.delete takes a key out)");
        await store("readwrite", (s) => s.put(m.value, key));
        return { value: null };
      }
      case "storage.delete": {
        const key = ns(m.key);
        await store("readwrite", (s) => s.delete(key));
        return { value: null };
      }
      default:
        throw new Refused(`there is no operation ${JSON.stringify(m.op)}: hello, tree, read, open, storage.get, storage.set or storage.delete`);
    }
  };

  const onMessage = (e: MessageEvent) => {
    if (closed || !frame.contentWindow || e.source !== frame.contentWindow) return;
    const m = e.data as Record<string, unknown> | null;
    if (!m || typeof m !== "object" || typeof m.id !== "number" || !("fontego" in m)) return;
    const id = m.id;
    if (m.fontego !== EXTENSION_BRIDGE_VERSION) {
      return post({ id, ok: false, error: `this page speaks version ${EXTENSION_BRIDGE_VERSION} of the protocol (fontego: ${EXTENSION_BRIDGE_VERSION})` });
    }
    if (typeof m.op !== "string") return post({ id, ok: false, error: "op is the operation's name" });
    answer(m).then(
      (r) => post({ id, ok: true, value: r.value }, r.transfer),
      (err: unknown) =>
        post({ id, ok: false, error: err instanceof Refused ? err.message : err instanceof ApiError ? messageOf(err) : err instanceof Error ? err.message : String(err) }),
    );
  };

  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const onTheme = () => post({ event: "theme", theme: themeNow() });

  window.addEventListener("message", onMessage);
  scheme.addEventListener("change", onTheme);

  function close() {
    if (closed) return;
    closed = true;
    work.abort();
    window.removeEventListener("message", onMessage);
    scheme.removeEventListener("change", onTheme);
  }

  return {
    el,
    option,
    update: (next) => {
      c = next;
      byPath = new Map(c.tree.files.map((n) => [n.path, n]));
    },
    setPath: (p) => {
      if (p === shownPath) return;
      shownPath = p;
      post({ event: "path", path: p });
    },
    changed: (rev, paths) => post({ event: "changes", rev, paths }),
    close,
  };
}
