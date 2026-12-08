// The files column: a bar (grid, tree or a view an extension adds, the path with a way up, and a filter by name), then
// the files as a grid of folders to go in and out of, as the tree of an IDE, or as the extension's page shows them,
// in a frame as wide as the workspace (extension.ts). Each person chooses, and their preferences in the API keep it.

import { api } from "../api.ts";
import { betaMark } from "../beta.ts";
import { clear, formatSize, h, icon, relativeTime } from "../dom.ts";
import type { FilesView } from "../../../core/src/preferences.ts";
import { filesView, setFilesView } from "../prefs.ts";
import { basename, copyable, dirname, messageOf, plural } from "../ui.ts";
import { nameMatches, treePane, type Node as TreeNode, type TreePane, type WorkspaceTree } from "./tree.ts";
import type { LastChange } from "../../../core/src/types.ts";
import { whoOf } from "../ui.ts";
import { extensionFrame, filesViews, type ExtensionFrame, type FilesViewOption } from "./extension.ts";
import { lastChanges } from "./last.ts";
import { fileNews, fileView, isMarkdown, markdownBody, searchView, type WorkspaceContext } from "./views.ts";

const README = /^readme(\.md|\.markdown|\.txt)?$/i;

/** How many files each folder has below it, at any depth ("" is the whole workspace) */
const counts = new WeakMap<WorkspaceTree, Map<string, number>>();
export function fileCount(tree: WorkspaceTree, dir: string): number {
  let m = counts.get(tree);
  if (!m) {
    m = new Map([["", tree.files.length]]);
    for (const f of tree.files) {
      const parts = f.path.split("/");
      for (let i = 1; i < parts.length; i++) {
        const d = parts.slice(0, i).join("/");
        m.set(d, (m.get(d) ?? 0) + 1);
      }
    }
    counts.set(tree, m);
  }
  return m.get(dir) ?? 0;
}

/** A tile, and how to add its last change once it comes */
function tile(c: WorkspaceContext, n: TreeNode, showDir = false): { el: HTMLElement; fill: (last: LastChange | null | undefined) => void } {
  const folder = n.type === "folder";
  const link = n.mode === "120000";
  // A top-level folder says what goes in it, as its admins wrote it; cut to two lines here, whole on hover.
  const note = folder ? c.folderNotes.get(n.path) : undefined;
  const size = h("span", {}, folder ? plural(fileCount(c.tree, n.path), "file") : link ? "link" : formatSize(n.size));
  const meta = h("div", { class: "tile-meta" }, size, c.rules.badge(n.path, folder, link));
  const el = h(
    "a",
    { class: `tile-card pressable${folder ? " is-folder" : ""}`, href: c.href({ path: n.path, search: null }) },
    h("div", { class: "tile-top" }, icon(folder ? "folder" : link ? "link" : "file"), h("span", { class: "tile-name" }, n.name)),
    note ? h("p", { class: "tile-desc", title: note }, note) : showDir && dirname(n.path) ? h("p", { class: "tile-desc mono" }, `${dirname(n.path)}/`) : null,
    meta,
  );
  const fill = (last: LastChange | null | undefined) => {
    if (!last) return;
    size.append(" · ", h("time", { datetime: last.date }, relativeTime(last.date)));
    meta.title = last.subject;
  };
  return { el, fill };
}

/**
 * The files are drawn at once and their last changes when they come, so a long history never holds up the grid. A
 * folder whose changes don't come keeps its files without them.
 */
function whenLastChanges(c: WorkspaceContext, dir: string, fill: (r: Map<string, LastChange | null | undefined>, folder: LastChange | null | undefined) => void) {
  lastChanges(c.w.slug, c.w.head, dir).then(
    (r) => fill(new Map(r.entries.map((e) => [e.path, e.last])), r.last),
    () => {},
  );
}

/** Where to start using an empty workspace or folder */
function emptyPanel(c: WorkspaceContext, dir: string): HTMLElement {
  return h(
    "div",
    { class: "panel" },
    h("strong", {}, dir ? "This folder is empty" : "This workspace has no files yet"),
    h("p", {}, "Get the folder on your computer and add files. Anything you put in it goes up to everyone."),
    h("div", { class: "connect-steps" }, copyable(`fontego clone ${c.w.slug}`), copyable(`fontego watch ${c.w.slug}`)),
  );
}

async function gridView(c: WorkspaceContext, dir: string, signal: AbortSignal): Promise<Node[]> {
  const folder = c.tree.folders.get(dir);
  if (!folder || !folder.children.length) return [emptyPanel(c, dir)];
  const tiles = folder.children.map((n) => ({ path: n.path, ...tile(c, n) }));
  whenLastChanges(c, dir, (last) => tiles.forEach((t) => t.fill(last.get(t.path))));
  const out: Node[] = [h("div", { class: "tile-grid" }, tiles.map((t) => t.el))];
  const readme = folder.children.find((n) => n.type === "file" && n.mode !== "120000" && README.test(n.name));
  if (readme) {
    const f = await api.file(c.w.slug, readme.path, signal, c.w.head);
    const text = new TextDecoder().decode(f.bytes);
    out.push(
      h(
        "article",
        { class: "file-view" },
        h(
          "div",
          { class: "file-head" },
          h("span", { class: "file-name" }, readme.name),
          h("span", { class: "size muted" }, formatSize(f.bytes.length)),
          h("div", { class: "tools" }, h("a", { class: "tool pressable", href: c.href({ path: readme.path, search: null }), title: `Open ${readme.name}`, "aria-label": "Open" }, icon("file"), h("span", {}, "Open"))),
        ),
        h("div", { class: "file-body" }, isMarkdown(readme.path) ? markdownBody(c, readme.path, text) : h("div", { class: "code-wrap" }, h("pre", { class: "code" }, h("code", {}, text)))),
      ),
    );
  }
  return out;
}

/** In the tree: a folder, with what it holds and when each one last changed */
function folderView(c: WorkspaceContext, dir: string): HTMLElement {
  const folder = c.tree.folders.get(dir);
  const kids = folder?.children ?? [];
  const count = plural(fileCount(c.tree, dir), "file");
  const head = h("span", { class: "size muted" }, count);
  const rows = kids.map((n) => {
    const when = h("span", { class: "when" });
    const row = h(
      "li",
      {},
      h(
        "a",
        { class: "pressable", href: c.href({ path: n.path, search: null }) },
        icon(n.type === "folder" ? "folder" : n.mode === "120000" ? "link" : "file"),
        h("span", { class: "tree-name" }, n.name),
        when,
      ),
    );
    return { path: n.path, row, when };
  });
  whenLastChanges(c, dir, (last, own) => {
    if (own) head.textContent = `${count} · last change ${relativeTime(own.date)} by ${whoOf(own)}`;
    for (const r of rows) {
      const l = last.get(r.path);
      if (!l) continue;
      r.when.textContent = `${l.subject} · ${relativeTime(l.date)}`;
      r.when.title = l.subject;
    }
  });
  return h(
    "article",
    { class: "file-view" },
    h("div", { class: "file-head" }, h("span", { class: "file-name" }, dir ? `${basename(dir)}/` : c.w.slug), head),
    kids.length
      ? h("ul", { class: "folder-list" }, rows.map((r) => r.row))
      : h("div", { class: "file-body" }, h("div", { class: "panel" }, h("p", { class: "muted" }, "No files yet."))),
  );
}

function searchInside(c: WorkspaceContext, q: string, onPick: () => void): HTMLElement {
  return h(
    "a",
    { class: "tree-row search-inside pressable", href: c.href({ search: q, path: null }), onclick: onPick },
    icon("search"),
    h("span", { class: "tree-name" }, `Search inside files for “${q}”`),
  );
}

/** While typing in the grid: the files and folders whose names match */
function matchGrid(c: WorkspaceContext, q: string, onPick: () => void): Node[] {
  const hits = nameMatches(c.tree.files, c.tree.folders.values(), q, true);
  return [
    hits.length ? h("div", { class: "tile-grid" }, hits.map((n) => tile(c, n, true).el)) : h("p", { class: "muted" }, "No file or folder names match."),
    h("p", {}, searchInside(c, q, onPick)),
  ];
}

function crumbs(c: WorkspaceContext, path: string): HTMLElement {
  const parts = path ? path.split("/") : [];
  return h(
    "nav",
    { class: "crumbs", "aria-label": "Path" },
    parts.length ? h("a", { href: c.href({ path: null, search: null }) }, c.w.slug) : h("span", {}, c.w.slug),
    parts.map((p, i) => [
      h("span", { class: "sep" }, "/"),
      i === parts.length - 1 ? h("span", {}, p) : h("a", { href: c.href({ path: parts.slice(0, i + 1).join("/"), search: null }) }, p),
    ]),
  );
}

/** What a new version of the workspace means for the file open on the left (views.ts, fileNews) */
export type FileNews = { path: string; editing: boolean; gone: boolean };

export interface Explorer {
  el: HTMLElement;
  /** Draws what the address asks for: a folder, a file or a search */
  update: (c: WorkspaceContext, signal: AbortSignal) => Promise<void>;
  /**
   * The workspace changed (someone else's commit): draws again what is open, where it is, with the new files. A file
   * being edited is never touched, nor one that was deleted; a search stays as it was asked. Says what happened to
   * the open file, if anything.
   */
  refresh: (c: WorkspaceContext, signal: AbortSignal) => Promise<FileNews | null>;
  /** After a refresh: what changed, for a view of an extension to read again (none: read the tree again) */
  changed: (rev: string | null, paths: string[]) => void;
  focusFilter: () => void;
  /** Leaving the workspace: a view's frame stops listening */
  close: () => void;
}

const BUILT_IN_VIEWS: readonly string[] = ["grid", "tree"];

/**
 * One per open workspace: the bar and the tree stay while moving between its files, and so does a view's frame.
 * `wide` gives the files the whole width of the workspace (the tabs on the right hide), while a view's frame shows.
 */
export function explorer(first: WorkspaceContext, navigate: (href: string) => void, onError: (e: unknown) => HTMLElement, wide: (on: boolean) => void): Explorer {
  let c = first;
  let mode: FilesView = filesView();
  /** The views the extensions add, once the server said which (once per page load) */
  let options: FilesViewOption[] | null = null;
  /** The frame of the view chosen, and where a file or a search shows while it is hidden */
  let ext: ExtensionFrame | null = null;
  let extContent: HTMLElement | null = null;
  /** A line of a file a view opened, to show once the file is drawn */
  let target: { path: string; line: number } | null = null;
  let tree: TreePane | null = null;
  let content: HTMLElement | null = null;
  let treeBody: HTMLElement | null = null;
  let last: AbortController | null = null;

  const filter = h("input", {
    class: "tree-filter",
    type: "search",
    id: "files-filter",
    placeholder: "Find a file or folder",
    "aria-label": "Find a file or folder by name",
    autocomplete: "off",
    spellcheck: "false",
  });
  const path = h("div", { class: "explorer-path" });
  const body = h("div", { class: "explorer-body" });
  const modeButtons = new Map<FilesView, HTMLButtonElement>();
  const option = (m: FilesView) => options?.find((o) => o.key === m) ?? null;
  const pressed = () => {
    for (const [k, x] of modeButtons) x.setAttribute("aria-pressed", String(k === mode));
  };
  /** Away from a view's frame: it stops listening, and the files go back to their column */
  const dropExtension = () => {
    ext?.close();
    ext = null;
    extContent = null;
    bar.classList.remove("is-extension", "is-frame");
    wide(false);
  };
  const show = (m: FilesView) => {
    mode = m;
    pressed();
    tree = null;
    dropExtension();
    redraw();
  };
  const modeButton = (m: FilesView, label: string, ic: string = m, title?: string) => {
    const b = h("button", { type: "button", class: "pressable", "aria-pressed": String(mode === m), "data-view": m, title }, icon(ic), label);
    b.addEventListener("click", () => {
      if (mode === m) return;
      const before = mode;
      // At once; if the API says no, back as it was, and the notice at the top says why.
      show(m);
      setFilesView(m).catch((e: unknown) => {
        if (mode !== m) return;
        show(before);
        c.done({ ok: false, content: `Couldn't keep the ${label} view: ${messageOf(e)}` });
      });
    });
    modeButtons.set(m, b);
    return b;
  };
  const switcher = h("div", { class: "view-switch", role: "group", "aria-label": "Show files as" }, modeButton("grid", "Grid"), modeButton("tree", "Tree"));
  /**
   * The views the extensions add, after Grid and Tree, each marked "(beta)": extensions are in beta, and while this
   * server has them off it offers none. A view chosen that this server doesn't have (any more, or now) shows as the
   * grid, and the choice stays as it was until the person picks another.
   */
  const ensureOptions = async () => {
    if (options) return;
    const list = await filesViews();
    if (options) return;
    options = list;
    for (const o of list) switcher.appendChild(modeButton(o.key, o.view.name, "extension", `${o.view.name}, from the extension ${o.extension.name} (beta)`)).append(betaMark());
    if (!BUILT_IN_VIEWS.includes(mode) && !option(mode)) mode = "grid";
    pressed();
  };
  const bar = h(
    "div",
    { class: "explorer-bar" },
    switcher,
    path,
    h("div", { class: "explorer-search" }, icon("search", "icon search-icon"), filter, h("kbd", { class: "kbd-hint", title: "Press / to find a file" }, "/")),
  );

  const picked = () => {
    filter.value = "";
    tree?.draw("");
  };

  const where = () => {
    const sel = c.loc.search === null ? c.loc.path : null;
    const isFolder = sel !== null && c.tree.folders.has(sel);
    const isFile = sel !== null && !isFolder;
    return { sel, isFile, dir: isFile ? dirname(sel!) : isFolder ? sel! : "" };
  };

  /** A view's frame for the view chosen, made once and kept while it stays chosen (a file shows below it, hidden) */
  const ensureExtension = (o: FilesViewOption) => {
    if (ext && ext.option.key === o.key && extContent && body.contains(ext.el)) return;
    dropExtension();
    ext = extensionFrame(o, c, where().dir, navigate, (p, line) => (target = line === null ? null : { path: p, line }));
    extContent = h("section", { class: "content extension-content", "aria-live": "polite" });
    bar.classList.add("is-extension");
    clear(body);
    body.append(ext.el, extContent);
  };

  /** The line a view asked for, once its file is drawn: in sight and marked */
  const showTarget = (inside: HTMLElement, sel: string | null) => {
    if (!target || target.path !== sel) return;
    const line = inside.querySelectorAll<HTMLElement>(".code .line")[target.line - 1];
    target = null;
    if (!line) return;
    line.classList.add("is-target");
    line.scrollIntoView({ block: "center" });
  };

  const main = async (signal: AbortSignal): Promise<Node[]> => {
    const { sel, isFile, dir } = where();
    try {
      if (c.loc.search !== null) return [await searchView(c, c.loc.search, navigate, signal)];
      if (isFile) return [await fileView(c, sel!, signal)];
      return mode === "grid" ? await gridView(c, dir, signal) : [folderView(c, dir)];
    } catch (e) {
      if (signal.aborted) throw e;
      return [onError(e)];
    }
  };

  /** The tree, built once, and the column beside it */
  const ensureTree = () => {
    if (tree && treeBody && body.contains(treeBody)) return;
    tree = treePane({
      slug: c.w.slug,
      root: c.tree.root,
      files: c.tree.files,
      selected: where().sel,
      fileHref: (p) => c.href({ path: p, search: null }),
      searchHref: (q) => c.href({ search: q, path: null }),
      badge: (p, folder) => c.rules.badge(p, folder),
      onPick: () => (filter.value = ""),
    });
    content = h("section", { class: "content", "aria-live": "polite" });
    treeBody = h("div", { class: "ws-body explorer-tree" }, tree.el, content);
    clear(body);
    body.appendChild(treeBody);
  };

  /** Runs one drawing of the column; a newer one, or the page's signal, stops it */
  const run = async <T>(signal: AbortSignal, draw: (mine: AbortSignal) => Promise<T>): Promise<T | undefined> => {
    last?.abort();
    const mine = new AbortController();
    last = mine;
    const stop = () => mine.abort();
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await draw(mine.signal);
    } catch (e) {
      if (!mine.signal.aborted) throw e;
      return undefined;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  };

  /** The column's content for what is open: the grid, the content beside the tree, or a view's frame */
  const fill = async (signal: AbortSignal) => {
    const { sel, isFile, dir } = where();
    if (ext && extContent) {
      const view = ext;
      const below = extContent;
      view.update(c);
      // A folder (or the top) is the view's: it shows them, as wide as the workspace, and hears which folder it is
      if (!isFile && c.loc.search === null) {
        view.setPath(dir);
        view.el.hidden = false;
        below.hidden = true;
        clear(below);
        bar.classList.add("is-frame");
        wide(true);
        return;
      }
      // A file or a search shows as always, with the way back to the view
      const drawn = await main(signal);
      if (signal.aborted) return;
      view.el.hidden = true;
      below.hidden = false;
      bar.classList.remove("is-frame");
      wide(false);
      clear(below);
      below.append(h("a", { class: "back-to-view pressable", href: c.href({ path: dir || null, search: null }) }, icon("back"), `Back to ${view.option.view.name}`), ...drawn);
      showTarget(below, sel);
      return;
    }
    if (mode === "grid") {
      if (filter.value.trim()) {
        clear(body);
        body.append(...matchGrid(c, filter.value.trim(), picked));
        return;
      }
      const view = await main(signal);
      // Someone started typing a name meanwhile: the matches stay
      if (signal.aborted || filter.value.trim()) return;
      clear(body);
      body.append(...view);
      return;
    }
    treeBody!.classList.toggle("has-selection", sel !== null || c.loc.search !== null);
    const view = await main(signal);
    if (signal.aborted) return;
    clear(content!);
    if (sel !== null || c.loc.search !== null) {
      content!.appendChild(h("a", { class: "back-to-files pressable", href: c.href({ path: null, search: null }) }, icon("back"), "All files"));
    }
    content!.append(...view);
  };

  const update = (next: WorkspaceContext, signal: AbortSignal) =>
    run(signal, async (mine) => {
      c = next;
      await ensureOptions();
      mine.throwIfAborted();
      const { sel, isFile, dir } = where();
      const at = isFile ? sel! : dir;
      const up = h(
        "a",
        {
          class: "tool pressable",
          href: at ? c.href({ path: dirname(at) || null, search: null }) : "#",
          "aria-label": "Up one folder",
          title: "Up one folder (Backspace)",
          "aria-disabled": at ? null : "true",
          onclick: (e: Event) => {
            if (!at) e.preventDefault();
          },
        },
        icon("up"),
      );
      clear(path);
      path.append(up, crumbs(c, c.loc.search !== null ? "" : at));
      const o = option(mode);
      if (o) ensureExtension(o);
      else if (mode === "tree") {
        ensureTree();
        tree!.select(sel);
        const q = filter.value.trim();
        if (q) tree!.draw(q);
      } else tree = null;
      await fill(mine);
    });

  const refresh = (next: WorkspaceContext, signal: AbortSignal) =>
    run(signal, async (mine): Promise<FileNews | null> => {
      c = next;
      const { sel, isFile } = where();
      if (mode === "tree") tree?.update(c.tree.root, c.tree.files);
      ext?.update(c);
      if (c.loc.search !== null) return null;
      if (isFile) {
        const news = fileNews(c.w.slug, sel!, c.tree);
        if (!news || news.editing || news.gone) return news;
      }
      // A view's frame hears what changed (changed, below) and reads it itself
      else if (ext) return null;
      await fill(mine);
      return null;
    }).then((r) => r ?? null);

  const redraw = () => void update(c, new AbortController().signal).catch(() => {});

  filter.addEventListener("input", () => {
    // A view of an extension has no filter of ours
    if (ext) return;
    const q = filter.value.trim();
    if (mode === "tree") return tree?.draw(q);
    if (q) {
      clear(body);
      body.append(...matchGrid(c, q, picked));
    } else redraw();
  });
  filter.addEventListener("keydown", (e) => {
    const q = filter.value.trim();
    if (e.key === "Enter" && q) {
      e.preventDefault();
      const firstHit = body.querySelector<HTMLAnchorElement>("a.tile-card, a.tree-row.match");
      picked();
      navigate(firstHit ? firstHit.getAttribute("href")! : c.href({ search: q, path: null }));
    } else if (e.key === "Escape" && filter.value) {
      e.stopPropagation();
      filter.value = "";
      if (mode === "tree") tree?.draw("");
      else redraw();
    } else if (e.key === "ArrowDown" && mode === "tree" && q) {
      e.preventDefault();
      tree?.focusFirst();
    }
  });

  return {
    el: h("section", { class: "ws-left", "aria-label": "Files" }, bar, body),
    update,
    refresh,
    changed: (rev, paths) => ext?.changed(rev, paths),
    focusFilter: () => {
      if (!ext) filter.focus(), filter.select();
    },
    close: dropExtension,
  };
}
