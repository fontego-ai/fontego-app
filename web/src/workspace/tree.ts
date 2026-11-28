// The file tree of a workspace: folders first, and keyboard like a desktop file tree. The explorer's filter, above it,
// turns it into the files whose names match (with a way to search inside the files).

import type { TreeEntry } from "../../../core/src/types.ts";
import { clear, h, icon } from "../dom.ts";

export interface Node {
  name: string;
  path: string;
  type: "file" | "folder";
  mode?: string;
  size?: number | null;
  /** A file's Git blob hash: tells whether it changed since it was opened */
  hash?: string;
  children: Node[];
}

export interface WorkspaceTree {
  root: Node;
  files: Node[];
  folders: Map<string, Node>;
}

export function buildTree(entries: TreeEntry[]): WorkspaceTree {
  const root: Node = { name: "", path: "", type: "folder", children: [] };
  const folders = new Map<string, Node>([["", root]]);
  const files: Node[] = [];
  const folder = (path: string): Node => {
    const found = folders.get(path);
    if (found) return found;
    const i = path.lastIndexOf("/");
    const parent = folder(i < 0 ? "" : path.slice(0, i));
    const node: Node = { name: path.slice(i + 1), path, type: "folder", children: [] };
    parent.children.push(node);
    folders.set(path, node);
    return node;
  };
  for (const e of entries) {
    if (e.type !== "blob") continue;
    const i = e.path.lastIndexOf("/");
    const parent = folder(i < 0 ? "" : e.path.slice(0, i));
    const node: Node = { name: e.path.slice(i + 1), path: e.path, type: "file", mode: e.mode, size: e.size, hash: e.hash, children: [] };
    parent.children.push(node);
    files.push(node);
  }
  const sort = (n: Node) => {
    n.children.sort((a, b) => (a.type !== b.type ? (a.type === "folder" ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: "base" })));
    n.children.forEach(sort);
  };
  sort(root);
  return { root, files, folders };
}

export interface TreeOptions {
  slug: string;
  root: Node;
  files: Node[];
  selected: string | null;
  fileHref: (path: string) => string;
  searchHref: (q: string) => string;
  /** Protected or Rejected, next to a file's name */
  badge: (path: string, folder: boolean) => HTMLElement | null;
  /** The person opened a match, or the search inside the files: the filter has done its job */
  onPick: () => void;
}

/** Files whose path has every word typed, folders first, the first 60 */
export function nameMatches(files: Node[], folders: Iterable<Node>, q: string, withFolders: boolean): Node[] {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (n: Node) => terms.every((t) => n.path.toLowerCase().includes(t));
  const dirs = withFolders ? [...folders].filter((f) => f.path && hit(f)).sort((a, b) => a.path.localeCompare(b.path)) : [];
  return [...dirs, ...files.filter(hit).sort((a, b) => a.path.localeCompare(b.path))].slice(0, 60);
}

function loadExpanded(slug: string): Set<string> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(`ws-tree-${slug}`) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

function saveExpanded(slug: string, set: Set<string>) {
  try {
    sessionStorage.setItem(`ws-tree-${slug}`, JSON.stringify([...set]));
  } catch {
    // private mode: the tree just forgets
  }
}

export interface TreePane {
  el: HTMLElement;
  /** The whole tree, or with a filter typed, the files whose names match */
  draw: (q: string) => void;
  /** Moves the selection without rebuilding the pane, so the scroll position and the focus stay */
  select: (path: string | null) => void;
  /** From the filter, down into the list */
  focusFirst: () => void;
  /** New files (someone changed the workspace): drawn again where it was, with the same folders open */
  update: (root: Node, files: Node[]) => void;
}

export function treePane(opts: TreeOptions): TreePane {
  const expanded = loadExpanded(opts.slug);
  const expandTo = (path: string | null) => {
    if (!path) return;
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) expanded.add(parts.slice(0, i).join("/"));
  };
  expandTo(opts.selected);
  const list = h("div", { class: "tree", role: "tree", "aria-label": "Files" });
  let query = "";

  const rows = () => [...list.querySelectorAll<HTMLElement>(".tree-row")];
  const focusRow = (el: HTMLElement | undefined) => {
    if (!el) return;
    for (const r of rows()) r.tabIndex = -1;
    el.tabIndex = 0;
    el.focus();
  };

  const renderTree = () => {
    clear(list);
    list.setAttribute("role", "tree");
    const walk = (node: Node, depth: number, into: HTMLElement) => {
      for (const child of node.children) {
        // CSP forbids style attributes; CSSOM is allowed.
        const indent = <T extends HTMLElement>(el: T): T => (el.style.setProperty("--depth", String(depth)), el);
        if (child.type === "folder") {
          const open = expanded.has(child.path);
          const row = indent(h(
            "button",
            { class: "tree-row folder pressable", type: "button", role: "treeitem", "aria-expanded": String(open), "data-path": child.path, tabindex: "-1" },
            icon("chevron", `icon chevron${open ? " open" : ""}`),
            icon("folder"),
            h("span", { class: "tree-name" }, child.name),
          ));
          row.addEventListener("click", () => {
            if (expanded.has(child.path)) expanded.delete(child.path);
            else expanded.add(child.path);
            saveExpanded(opts.slug, expanded);
            renderTree();
            focusRow(list.querySelector<HTMLElement>(`[data-path="${CSS.escape(child.path)}"]`) ?? undefined);
          });
          into.appendChild(row);
          if (open) walk(child, depth + 1, into);
        } else {
          const current = child.path === opts.selected;
          into.appendChild(
            indent(h(
              "a",
              {
                class: `tree-row file pressable${current ? " current" : ""}`,
                href: opts.fileHref(child.path),
                role: "treeitem",
                "aria-current": current ? "page" : null,
                "data-path": child.path,
                tabindex: "-1",
              },
              h("span", { class: "chevron-space" }),
              icon(child.mode === "120000" ? "link" : "file"),
              h("span", { class: "tree-name" }, child.name),
              opts.badge(child.path, false),
            )),
          );
        }
      }
    };
    walk(opts.root, 0, list);
    if (!opts.root.children.length) list.appendChild(h("p", { class: "muted pad" }, "This workspace has no files yet."));
    const current = list.querySelector<HTMLElement>(".current") ?? list.querySelector<HTMLElement>(".tree-row");
    if (current) current.tabIndex = 0;
  };

  const renderMatches = (q: string) => {
    clear(list);
    list.setAttribute("role", "listbox");
    const matches = nameMatches(opts.files, [], q, false);
    for (const f of matches) {
      const slash = f.path.lastIndexOf("/");
      list.appendChild(
        h(
          "a",
          { class: "tree-row match pressable", href: opts.fileHref(f.path), role: "option", tabindex: "-1", "data-path": f.path },
          icon(f.mode === "120000" ? "link" : "file"),
          h("span", { class: "tree-name" }, f.name, slash > 0 ? h("span", { class: "tree-dir" }, f.path.slice(0, slash)) : null),
        ),
      );
    }
    if (!matches.length) list.appendChild(h("p", { class: "muted pad" }, "No file names match."));
    list.appendChild(
      h("a", { class: "tree-row search-inside pressable", href: opts.searchHref(q), role: "option", tabindex: "-1" }, icon("search"), h("span", { class: "tree-name" }, `Search inside files for “${q}”`)),
    );
  };

  // Opening a match ends the search, so the tree shows where the file lives.
  list.addEventListener("click", (e) => {
    if ((e.target as Element).closest(".match, .search-inside")) {
      query = "";
      opts.onPick();
    }
  });

  list.addEventListener("keydown", (e) => {
    const all = rows();
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    const row = all[at]!;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(all[at + 1]);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusRow(all[at - 1]);
    } else if (e.key === "ArrowRight" && row.classList.contains("folder")) {
      e.preventDefault();
      if (row.getAttribute("aria-expanded") === "false") row.click();
      else focusRow(all[at + 1]);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      const path = row.dataset.path ?? "";
      if (row.classList.contains("folder") && row.getAttribute("aria-expanded") === "true") row.click();
      else {
        const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
        if (parent) focusRow(list.querySelector<HTMLElement>(`[data-path="${CSS.escape(parent)}"]`) ?? undefined);
      }
    } else if (e.key === "Home") {
      e.preventDefault();
      focusRow(all[0]);
    } else if (e.key === "End") {
      e.preventDefault();
      focusRow(all[all.length - 1]);
    }
  });

  renderTree();
  const el = h("aside", { class: "tree-pane" }, list);
  const draw = (q: string) => {
    query = q;
    if (q) renderMatches(q);
    else renderTree();
  };
  const select = (path: string | null) => {
    opts.selected = path;
    expandTo(path);
    if (query) return; // someone is typing a new search: leave it alone
    const hadFocus = list.contains(document.activeElement);
    const scroll = list.scrollTop;
    renderTree();
    list.scrollTop = scroll;
    const current = list.querySelector<HTMLElement>(".current");
    current?.scrollIntoView({ block: "nearest" });
    if (hadFocus && current) focusRow(current);
  };
  const update = (root: Node, files: Node[]) => {
    opts.root = root;
    opts.files = files;
    const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.path : undefined;
    const scroll = list.scrollTop;
    draw(query);
    list.scrollTop = scroll;
    if (focused !== undefined) focusRow(list.querySelector<HTMLElement>(`[data-path="${CSS.escape(focused)}"]`) ?? undefined);
  };
  return { el, draw, select, focusFirst: () => focusRow(rows()[0]), update };
}
