// The file tree of a workspace: folders first, keyboard like a desktop file tree, and a filter that finds files by
// name as you type (with a way to search inside the files).

import type { TreeEntry } from "../../core/src/types.ts";
import { clear, h, icon } from "./dom.ts";

export interface Node {
  name: string;
  path: string;
  type: "file" | "folder";
  mode?: string;
  size?: number | null;
  children: Node[];
}

export function buildTree(entries: TreeEntry[]): { root: Node; files: Node[]; folders: Set<string> } {
  const root: Node = { name: "", path: "", type: "folder", children: [] };
  const byPath = new Map<string, Node>([["", root]]);
  const folders = new Set<string>();
  const files: Node[] = [];
  const folder = (path: string): Node => {
    const found = byPath.get(path);
    if (found) return found;
    const i = path.lastIndexOf("/");
    const parent = folder(i < 0 ? "" : path.slice(0, i));
    const node: Node = { name: path.slice(i + 1), path, type: "folder", children: [] };
    parent.children.push(node);
    byPath.set(path, node);
    folders.add(path);
    return node;
  };
  for (const e of entries) {
    if (e.type !== "blob") continue;
    const i = e.path.lastIndexOf("/");
    const parent = folder(i < 0 ? "" : e.path.slice(0, i));
    const node: Node = { name: e.path.slice(i + 1), path: e.path, type: "file", mode: e.mode, size: e.size, children: [] };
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
  navigate: (href: string) => void;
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

export function treePane(opts: TreeOptions): { el: HTMLElement; focusFilter: () => void; select: (path: string | null) => void } {
  const expanded = loadExpanded(opts.slug);
  const expandTo = (path: string | null) => {
    if (!path) return;
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) expanded.add(parts.slice(0, i).join("/"));
  };
  expandTo(opts.selected);
  const list = h("div", { class: "tree", role: "tree", "aria-label": "Files" });
  const filter = h("input", {
    class: "tree-filter",
    type: "search",
    placeholder: "Find a file",
    "aria-label": "Find a file by name",
    autocomplete: "off",
    spellcheck: "false",
  });
  const hint = h("kbd", { class: "kbd-hint", title: "Press / to find a file" }, "/");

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
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = opts.files.filter((f) => terms.every((t) => f.path.toLowerCase().includes(t))).slice(0, 60);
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

  filter.addEventListener("input", () => {
    const q = filter.value.trim();
    if (q) renderMatches(q);
    else renderTree();
  });
  filter.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(rows()[0]);
    } else if (e.key === "Enter") {
      const first = rows()[0] as HTMLAnchorElement | undefined;
      if (first?.href) {
        filter.value = ""; // the search is done; the tree comes back with the file selected
        opts.navigate(first.getAttribute("href")!);
      }
    } else if (e.key === "Escape") {
      filter.value = "";
      renderTree();
    }
  });

  // Opening a match ends the search, so the tree shows where the file lives.
  list.addEventListener("click", (e) => {
    if ((e.target as Element).closest(".match, .search-inside")) filter.value = "";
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
      if (at === 0 && filter.value) filter.focus();
      else focusRow(all[at - 1]);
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
  const el = h("div", { class: "tree-pane" }, h("div", { class: "tree-search" }, icon("search", "icon search-icon"), filter, hint), list);
  /** Moves the selection without rebuilding the pane, so the scroll position and the focus stay. */
  const select = (path: string | null) => {
    opts.selected = path;
    expandTo(path);
    if (filter.value) return; // someone is typing a new search: leave it alone
    const hadFocus = list.contains(document.activeElement) || document.activeElement === filter;
    const scroll = list.scrollTop;
    renderTree();
    list.scrollTop = scroll;
    const current = list.querySelector<HTMLElement>(".current");
    current?.scrollIntoView({ block: "nearest" });
    if (hadFocus && current) focusRow(current);
  };
  return { el, focusFilter: () => filter.focus(), select };
}
