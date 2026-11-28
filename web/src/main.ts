// The web app: a sidebar with every workspace by category, and a main area with the workspaces or the open one.
// Read-only in this version. Routes live in the URL hash, so Back, reload and shared links work.

import type { InstanceInfo, LinkInfo, Me, WorkspaceInfo } from "../../core/src/types.ts";
import { looksLikeText } from "../../core/src/paths.ts";
import { ADMIN_TABS, renderAdmin, type AdminTab } from "./admin.ts";
import { api, ApiError, fileUrl } from "./api.ts";
import { append, clear, formatSize, h, icon, relativeTime } from "./dom.ts";
import { renderMarkdown } from "./markdown.ts";
import { buildTree, treePane, type Node } from "./tree.ts";

const appEl = document.getElementById("app")!;
const APP_NAME = appEl.dataset.name || "Fontego";
const APP_VERSION = appEl.dataset.version || "";

interface State {
  me: Me | null;
  workspaces: WorkspaceInfo[];
  trees: Map<string, ReturnType<typeof buildTree>>;
}
const state: State = { me: null, workspaces: [], trees: new Map() };

const ROLE_TEXT: Record<string, string> = { reader: "Read only", editor: "Can edit", admin: "Admin" };

// --- routes ---

type Route =
  | { name: "login"; code: string | null; next: string | null }
  | { name: "link"; token: string }
  | { name: "forgot" }
  | { name: "authorize"; query: URLSearchParams; raw: string }
  | { name: "admin"; tab: AdminTab }
  | { name: "device"; code: string }
  | { name: "home"; category: string | null }
  | { name: "workspace"; slug: string; view: "files" | "history" | "search"; path: string | null; q: string };

function parseRoute(): Route {
  const raw = location.hash.replace(/^#/, "") || "/";
  const [pathPart = "/", query = ""] = raw.split("?");
  const params = new URLSearchParams(query);
  const parts = pathPart.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "login") {
    const next = params.get("next");
    return { name: "login", code: params.get("code"), next: next && /^\/[\w/%.~?=&+-]*$/.test(next) ? next : null };
  }
  if (parts[0] === "link" && parts[1]) return { name: "link", token: parts[1] };
  if (parts[0] === "forgot") return { name: "forgot" };
  if (parts[0] === "authorize") return { name: "authorize", query: params, raw };
  if (parts[0] === "device") return { name: "device", code: params.get("code") ?? "" };
  if (parts[0] === "admin") return { name: "admin", tab: ADMIN_TABS.find(([t]) => t === parts[1])?.[0] ?? "people" };
  if (parts[0] === "c" && parts[1] !== undefined) return { name: "home", category: parts[1] };
  if (parts[0] === "w" && parts[1]) {
    const slug = parts[1];
    if (parts[2] === "f" && parts.length > 3) return { name: "workspace", slug, view: "files", path: parts.slice(3).join("/"), q: "" };
    if (parts[2] === "history") return { name: "workspace", slug, view: "history", path: null, q: "" };
    if (parts[2] === "search") return { name: "workspace", slug, view: "search", path: null, q: params.get("q") ?? "" };
    return { name: "workspace", slug, view: "files", path: null, q: "" };
  }
  return { name: "home", category: null };
}

const enc = encodeURIComponent;
const hrefs = {
  home: () => "#/",
  category: (c: string) => `#/c/${enc(c)}`,
  workspace: (slug: string) => `#/w/${enc(slug)}`,
  file: (slug: string, path: string) => `#/w/${enc(slug)}/f/${path.split("/").map(enc).join("/")}`,
  history: (slug: string) => `#/w/${enc(slug)}/history`,
  search: (slug: string, q: string) => `#/w/${enc(slug)}/search?q=${enc(q)}`,
};
const go = (href: string) => {
  if (location.hash === href) void render();
  else location.hash = href;
};

// --- pressed feedback: show the press on pointer down, without waiting for the release ---

document.addEventListener("pointerdown", (e) => {
  const el = (e.target as Element).closest?.(".pressable");
  if (!el) return;
  el.classList.add("is-pressed");
  const up = () => {
    el.classList.remove("is-pressed");
    document.removeEventListener("pointerup", up);
    document.removeEventListener("pointercancel", up);
  };
  document.addEventListener("pointerup", up);
  document.addEventListener("pointercancel", up);
});

// --- layout ---

const sidebar = h("nav", { class: "sidebar", "aria-label": "Workspaces" });
const main = h("main", { class: "main", id: "main", tabindex: "-1" });
const menuButton = h("button", { class: "menu-button pressable", type: "button", "aria-label": "Show workspaces", "aria-expanded": "false" }, icon("menu"));
const topbar = h("header", { class: "topbar" }, menuButton, h("a", { class: "brand", href: "#/" }, h("img", { src: "/favicon.svg", alt: "", class: "brand-mark" }), APP_NAME));
const scrim = h("div", { class: "scrim" });
const setDrawer = (open: boolean) => {
  document.body.classList.toggle("drawer-open", open);
  menuButton.setAttribute("aria-expanded", String(open));
};
menuButton.addEventListener("click", () => setDrawer(!document.body.classList.contains("drawer-open")));
scrim.addEventListener("click", () => setDrawer(false));

function shell() {
  clear(appEl);
  append(appEl, [h("a", { class: "skip", href: "#main" }, "Skip to content"), topbar, h("div", { class: "layout" }, sidebar, scrim, main)]);
}

function byCategory(list: WorkspaceInfo[]): Array<[string, WorkspaceInfo[]]> {
  const groups = new Map<string, WorkspaceInfo[]>();
  for (const w of list) {
    const k = w.category || "";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(w);
  }
  return [...groups.entries()].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
}

function renderSidebar(route: Route) {
  clear(sidebar);
  const active = (cond: boolean) => (cond ? "page" : null);
  const groups = byCategory(state.workspaces);
  append(sidebar, [
    h("a", { class: "brand sidebar-brand", href: "#/" }, h("img", { src: "/favicon.svg", alt: "", class: "brand-mark" }), APP_NAME),
    h(
      "a",
      { class: "nav-item all pressable", href: hrefs.home(), "aria-current": active(route.name === "home" && !route.category) },
      "All workspaces",
      h("span", { class: "count" }, String(state.workspaces.length)),
    ),
    groups.map(([cat, list]) =>
      h(
        "section",
        { class: "nav-group" },
        cat
          ? h("a", { class: "nav-category pressable", href: hrefs.category(cat), "aria-current": active(route.name === "home" && route.category === cat) }, cat)
          : groups.length > 1
            ? h("span", { class: "nav-category plain" }, "Other")
            : null,
        list.map((w) =>
          h(
            "a",
            { class: "nav-item pressable", href: hrefs.workspace(w.slug), "aria-current": active(route.name === "workspace" && route.slug === w.slug) },
            h("span", { class: "nav-name" }, w.name),
          ),
        ),
      ),
    ),
    state.me?.user.isAdmin
      ? h("a", { class: "nav-item admin-link pressable", href: "#/admin", "aria-current": active(route.name === "admin") }, "Admin")
      : null,
    h(
      "footer",
      { class: "sidebar-footer" },
      h("div", { class: "who" }, h("strong", {}, state.me?.user.name || state.me?.user.email || ""), state.me?.user.name ? h("span", {}, state.me.user.email) : null),
      h(
        "button",
        {
          class: "link-button pressable",
          type: "button",
          onclick: async () => {
            await api.signOut().catch(() => {});
            state.me = null;
            go("#/login");
          },
        },
        "Sign out",
      ),
      h("span", { class: "version" }, APP_VERSION ? `v${APP_VERSION}` : ""),
    ),
  ]);
}

function errorPanel(e: unknown): HTMLElement {
  const err = e instanceof ApiError ? e : null;
  return h(
    "div",
    { class: "panel error", role: "alert" },
    h("strong", {}, err?.status === 404 ? "Not found" : "Something went wrong"),
    h("p", {}, err?.message ?? String((e as Error)?.message ?? e)),
    err?.hint ? h("p", { class: "muted" }, err.hint) : null,
  );
}

// --- home: every workspace as a card ---

function workspaceCard(w: WorkspaceInfo): HTMLElement {
  return h(
    "a",
    { class: "card pressable", href: hrefs.workspace(w.slug) },
    h("div", { class: "card-top" }, h("h2", {}, w.name), w.category ? h("span", { class: "chip" }, w.category) : null),
    w.description ? h("p", { class: "card-desc" }, w.description) : h("p", { class: "card-desc muted" }, "No description yet."),
    h(
      "div",
      { class: "card-meta" },
      h("span", {}, w.updatedAt ? `Updated ${relativeTime(w.updatedAt)}${w.updatedBy ? ` by ${w.updatedBy}` : ""}` : "Empty"),
      w.role ? h("span", { class: `role role-${w.role}` }, ROLE_TEXT[w.role] ?? w.role) : null,
    ),
  );
}

function renderHome(category: string | null) {
  open = null;
  clear(main);
  const list = category === null ? state.workspaces : state.workspaces.filter((w) => w.category === category);
  const title = category ?? "Workspaces";
  document.title = `${title} · ${APP_NAME}`;
  const grid = h("div", { class: "cards" });
  const filter = h("input", { class: "filter", type: "search", placeholder: "Filter by name or description", "aria-label": "Filter workspaces", autocomplete: "off" });
  const draw = () => {
    clear(grid);
    const terms = filter.value.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = list.filter((w) => terms.every((t) => `${w.name} ${w.slug} ${w.description} ${w.category}`.toLowerCase().includes(t)));
    if (shown.length) append(grid, shown.map(workspaceCard));
    else if (list.length) grid.appendChild(h("p", { class: "muted" }, "No workspace matches the filter."));
  };
  filter.addEventListener("input", draw);
  draw();
  append(main, [
    h(
      "div",
      { class: "page-head" },
      h("div", {}, h("h1", {}, title), h("p", { class: "muted" }, `${list.length} workspace${list.length === 1 ? "" : "s"}`)),
      list.length > 1 ? filter : null,
    ),
    list.length
      ? grid
      : h(
          "div",
          { class: "panel empty" },
          h("strong", {}, "No workspaces here yet"),
          state.me?.user.isAdmin
            ? h("p", {}, "Create one in ", h("a", { href: "#/admin/workspaces" }, "Admin › Workspaces"), ", or with ", h("code", {}, "fontego workspace create SLUG"), ".")
            : h("p", {}, "Ask an admin to add you to a workspace."),
        ),
  ]);
  keyTarget = filter;
}

// --- one workspace ---

let keyTarget: HTMLInputElement | null = null;

async function getTree(slug: string, head: string | null) {
  const cached = state.trees.get(slug);
  if (cached && (cached as { head?: string | null }).head === head) return cached;
  const t = await api.tree(slug);
  const built = Object.assign(buildTree(t.entries), { head });
  state.trees.set(slug, built);
  return built;
}

function resolveRelative(fromPath: string, target: string): string | null {
  const clean = target.split("#")[0]!.split("?")[0]!;
  if (!clean) return null;
  const base = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")).split("/") : [];
  const parts = clean.startsWith("/") ? [] : [...base];
  for (const seg of clean.replace(/^\/+/, "").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(decodeURIComponent(seg));
  }
  return parts.join("/");
}

const isMarkdown = (p: string) => /\.(md|markdown|mdx)$/i.test(p);
const isImage = (p: string) => /\.(png|jpe?g|gif|webp|svg|avif)$/i.test(p);

function pathCrumbs(slug: string, path: string): HTMLElement {
  const parts = path.split("/");
  return h(
    "div",
    { class: "crumbs" },
    parts.map((p, i) => [i ? h("span", { class: "sep" }, "/") : null, i === parts.length - 1 ? h("strong", {}, p) : h("span", {}, p)]),
  );
}

function fileActions(slug: string, path: string): HTMLElement {
  const copy = h("button", { class: "tool pressable", type: "button", title: "Copy the path" }, icon("copy"), h("span", {}, "Copy path"));
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(path);
      copy.lastElementChild!.textContent = "Copied";
      setTimeout(() => (copy.lastElementChild!.textContent = "Copy path"), 1500);
    } catch {
      copy.lastElementChild!.textContent = "Can't copy here";
    }
  });
  return h(
    "div",
    { class: "tools" },
    copy,
    h("a", { class: "tool pressable", href: fileUrl(slug, path, true), title: "Download this file" }, icon("download"), h("span", {}, "Download")),
  );
}

async function fileView(slug: string, path: string, tree: ReturnType<typeof buildTree>): Promise<HTMLElement> {
  if (tree.folders.has(path)) {
    const find = (n: Node): Node | undefined => (n.path === path ? n : n.children.map(find).find(Boolean));
    const node = find(tree.root);
    return h(
      "article",
      { class: "file-view" },
      h("div", { class: "file-head" }, pathCrumbs(slug, path)),
      h(
        "ul",
        { class: "folder-list" },
        (node?.children ?? []).map((c) =>
          h("li", {}, h("a", { href: hrefs.file(slug, c.path) }, icon(c.type === "folder" ? "folder" : "file"), c.name, c.type === "folder" ? "/" : "")),
        ),
      ),
    );
  }
  const f = await api.file(slug, path);
  const head = h("div", { class: "file-head" }, pathCrumbs(slug, path), h("span", { class: "muted size" }, formatSize(f.bytes.length)), fileActions(slug, path));
  let body: HTMLElement;
  if (f.mode === "120000") {
    const target = new TextDecoder().decode(f.bytes);
    const resolved = resolveRelative(path, target);
    body = h(
      "div",
      { class: "panel" },
      icon("link"),
      " This is a link to ",
      resolved !== null ? h("a", { href: hrefs.file(slug, resolved) }, target) : h("code", {}, target),
      ".",
    );
  } else if (isImage(path)) {
    body = h("div", { class: "image" }, h("img", { src: fileUrl(slug, path), alt: path }));
  } else if (!looksLikeText(f.bytes)) {
    body = h("div", { class: "panel" }, "Binary file (", formatSize(f.bytes.length), "). ", h("a", { href: fileUrl(slug, path, true) }, "Download it"), " to open it.");
  } else {
    const text = new TextDecoder().decode(f.bytes);
    if (isMarkdown(path)) {
      body = renderMarkdown(text, {
        relative: (target) => {
          const p = resolveRelative(path, target);
          return p === null ? null : hrefs.file(slug, p);
        },
      });
    } else {
      const lines = text.replace(/\n$/, "").split("\n");
      const shown = lines.slice(0, 5000);
      body = h(
        "div",
        { class: "code-wrap" },
        h("pre", { class: "code" }, h("code", {}, shown.map((l) => h("span", { class: "line" }, l + "\n")))),
        lines.length > shown.length ? h("p", { class: "muted pad" }, `Showing 5,000 of ${lines.length} lines. Download the file to see it all.`) : null,
      );
    }
  }
  return h("article", { class: "file-view" }, head, h("div", { class: "file-body" }, body));
}

async function historyView(slug: string): Promise<HTMLElement> {
  const commits = await api.history(slug);
  return h(
    "article",
    { class: "history" },
    h("h2", {}, "History"),
    commits.length
      ? h(
          "ol",
          { class: "commits" },
          commits.map((c) =>
            h(
              "li",
              {},
              h("div", { class: "commit-msg" }, c.message.split("\n")[0]),
              h(
                "div",
                { class: "muted commit-meta" },
                c.author.name || c.author.email,
                " · ",
                h("time", { datetime: c.date, title: new Date(c.date).toLocaleString() }, relativeTime(c.date)),
                c.trailers.Client ? ` · from ${c.trailers.Client}` : "",
                " · ",
                h("code", {}, c.commit.slice(0, 8)),
              ),
            ),
          ),
        )
      : h("p", { class: "muted" }, "No changes yet."),
  );
}

async function searchView(slug: string, q: string): Promise<HTMLElement> {
  const input = h("input", { class: "filter", type: "search", value: q, placeholder: "Search inside files", "aria-label": "Search inside files" });
  const form = h("form", { class: "search-form", role: "search" }, icon("search", "icon search-icon"), input);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (input.value.trim()) go(hrefs.search(slug, input.value.trim()));
  });
  const out = h("article", { class: "search" }, form);
  if (q.trim().length < 2) {
    out.appendChild(h("p", { class: "muted" }, "Type at least 2 characters."));
    return out;
  }
  const hits = await api.search(slug, q);
  const byFile = new Map<string, typeof hits>();
  for (const hit of hits) {
    if (!byFile.has(hit.path)) byFile.set(hit.path, []);
    byFile.get(hit.path)!.push(hit);
  }
  out.appendChild(
    h("p", { class: "muted" }, hits.length ? `${hits.length} line${hits.length === 1 ? "" : "s"} in ${byFile.size} file${byFile.size === 1 ? "" : "s"}` : `Nothing found for “${q}”.`),
  );
  for (const [path, list] of byFile) {
    out.appendChild(
      h(
        "section",
        { class: "hit-file" },
        h("a", { class: "hit-path", href: hrefs.file(slug, path) }, path),
        h("ul", {}, list.map((hit) => h("li", {}, h("span", { class: "line-no" }, String(hit.line)), h("span", {}, hit.text)))),
      ),
    );
  }
  return out;
}

interface OpenWorkspace {
  slug: string;
  head: string | null;
  tree: ReturnType<typeof buildTree>;
  pane: ReturnType<typeof treePane>;
  body: HTMLElement;
  content: HTMLElement;
  tabs: { files: HTMLElement; history: HTMLElement };
}
let open: OpenWorkspace | null = null;

/** Builds the workspace frame (header, tabs, tree). Moving between files of the same workspace keeps it. */
async function workspaceFrame(route: Extract<Route, { name: "workspace" }>): Promise<{ w: WorkspaceInfo; frame: OpenWorkspace }> {
  const w = state.workspaces.find((x) => x.slug === route.slug) ?? (await api.workspace(route.slug));
  if (open && open.slug === w.slug && open.head === w.head && main.contains(open.body)) return { w, frame: open };

  const tree = await getTree(route.slug, w.head);
  const content = h("section", { class: "content", "aria-live": "polite" });
  const pane = treePane({
    slug: route.slug,
    root: tree.root,
    files: tree.files,
    selected: route.path,
    fileHref: (p) => hrefs.file(route.slug, p),
    searchHref: (q) => hrefs.search(route.slug, q),
    navigate: go,
  });
  const members = h("p", { class: "members muted" });
  api
    .members(route.slug)
    .then((m) => append(members, [`${m.length} member${m.length === 1 ? "" : "s"}: `, m.map((x, i) => [i ? ", " : "", x.name || x.email, h("span", { class: "muted" }, ` (${x.role})`)])]))
    .catch(() => {});
  const tabs = {
    files: h("a", { class: "tab pressable", href: hrefs.workspace(w.slug) }, icon("file"), "Files"),
    history: h("a", { class: "tab pressable", href: hrefs.history(w.slug) }, icon("history"), "History"),
  };
  const body = h("div", { class: "ws-body" }, pane.el, content);
  clear(main);
  append(main, [
    h(
      "header",
      { class: "ws-head" },
      h("nav", { class: "crumbs", "aria-label": "Breadcrumb" }, h("a", { href: hrefs.home() }, "Workspaces"), w.category ? [h("span", { class: "sep" }, "/"), h("a", { href: hrefs.category(w.category) }, w.category)] : null),
      h("div", { class: "ws-title" }, h("h1", {}, h("a", { href: hrefs.workspace(w.slug) }, w.name)), w.role ? h("span", { class: `role role-${w.role}` }, ROLE_TEXT[w.role]) : null),
      w.description ? h("p", { class: "ws-desc" }, w.description) : h("p", { class: "ws-desc muted" }, "No description yet."),
      h("div", { class: "ws-meta" }, h("span", { class: "muted" }, w.updatedAt ? `Updated ${relativeTime(w.updatedAt)}${w.updatedBy ? ` by ${w.updatedBy}` : ""}` : "No changes yet"), members),
      h("nav", { class: "tabs", "aria-label": "Workspace" }, tabs.files, tabs.history),
    ),
    body,
  ]);
  open = { slug: w.slug, head: w.head, tree, pane, body, content, tabs };
  return { w, frame: open };
}

async function renderWorkspace(route: Extract<Route, { name: "workspace" }>) {
  const { w, frame } = await workspaceFrame(route);
  document.title = `${route.path ?? w.name} · ${APP_NAME}`;
  keyTarget = null;
  focusFilter = frame.pane.focusFilter;
  frame.pane.select(route.path);
  frame.tabs.files.toggleAttribute("aria-current", route.view === "files");
  if (route.view === "files") frame.tabs.files.setAttribute("aria-current", "page");
  frame.tabs.history.toggleAttribute("aria-current", route.view === "history");
  if (route.view === "history") frame.tabs.history.setAttribute("aria-current", "page");
  frame.body.classList.toggle("has-selection", !!route.path || route.view !== "files");

  const { content, tree } = frame;
  const ticket = Symbol();
  renderTicket = ticket;
  try {
    let view: HTMLElement;
    if (route.view === "history") view = await historyView(route.slug);
    else if (route.view === "search") view = await searchView(route.slug, route.q);
    else if (route.path) view = await fileView(route.slug, route.path, tree);
    else {
      const readme = tree.files.find((f) => /^readme(\.md|\.markdown|\.txt)?$/i.test(f.path));
      view = readme
        ? await fileView(route.slug, readme.path, tree)
        : h("div", { class: "panel empty" }, h("strong", {}, "Pick a file on the left"), h("p", { class: "muted" }, "Or press / to find one by name."));
    }
    if (renderTicket !== ticket) return; // a newer navigation won
    clear(content);
    if (route.path || route.view !== "files") {
      content.appendChild(h("a", { class: "back-to-files pressable", href: hrefs.workspace(w.slug) }, icon("back"), "Files"));
    }
    content.appendChild(view);
  } catch (e) {
    if (renderTicket !== ticket) return;
    clear(content);
    content.appendChild(errorPanel(e));
  }
}

let renderTicket: symbol | null = null;
let focusFilter: (() => void) | null = null;

document.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement;
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || t.closest("input, textarea, [contenteditable]")) return;
  e.preventDefault();
  if (keyTarget) keyTarget.focus();
  else focusFilter?.();
});

// --- sign in, forgotten passwords and one-time links ---

/** Same minimum as the server (MIN_PASSWORD in core); the server checks it too. */
const MIN_PASSWORD = 15;

const brandRow = () => h("div", { class: "brand" }, h("img", { src: "/favicon.svg", alt: "", class: "brand-mark" }), APP_NAME);

function card(...children: Array<HTMLElement | string | null>): HTMLFormElement {
  const form = h("form", { class: "login-card" }, brandRow(), ...children);
  clear(appEl);
  appEl.appendChild(h("div", { class: "login" }, form));
  return form;
}

const messageOf = (err: unknown) => (err instanceof ApiError ? err.message : "Can't reach the server.");

/** Runs a form's action with its button disabled and errors shown in place. */
function onSubmit(form: HTMLFormElement, submit: HTMLButtonElement, error: HTMLElement, action: () => Promise<void>) {
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    submit.disabled = true;
    error.textContent = "";
    try {
      await action();
    } catch (err) {
      error.textContent = messageOf(err);
    } finally {
      submit.disabled = false;
    }
  });
}

/** `next`: where to go once signed in (a page that needed it, such as connecting the CLI). */
function renderLogin(message?: string, next?: string) {
  document.title = `Sign in · ${APP_NAME}`;
  const email = h("input", { id: "email", type: "email", autocomplete: "username", spellcheck: "false", required: true });
  const password = h("input", { id: "password", type: "password", autocomplete: "current-password", required: true });
  const error = h("p", { class: "form-error", role: "alert" }, message ?? "");
  const submit = h("button", { class: "primary pressable", type: "submit" }, "Sign in");
  const token = h("input", { id: "token", type: "password", autocomplete: "off", spellcheck: "false" });
  const useToken = h("button", { class: "secondary pressable", type: "button" }, "Sign in with the token");
  const form = card(
    h("h1", {}, "Sign in"),
    h("label", { for: "email" }, "Email"),
    email,
    h("label", { for: "password" }, "Password"),
    password,
    error,
    submit,
    h("p", { class: "small" }, h("a", { href: "#/forgot" }, "Forgot your password?")),
    h(
      "details",
      { class: "small muted" },
      h("summary", {}, "Use an access token instead"),
      h("p", {}, "From your terminal, ", h("code", {}, "fontego open"), " opens this page already signed in. Or paste a token:"),
      token,
      useToken,
    ),
  );
  const after = next ? `#${next}` : "#/";
  onSubmit(form, submit, error, async () => {
    await api.signIn({ email: email.value.trim(), password: password.value });
    password.value = "";
    state.me = null;
    go(after);
  });
  useToken.addEventListener("click", async () => {
    error.textContent = "";
    try {
      await api.signIn({ token: token.value.trim() });
      token.value = "";
      state.me = null;
      go(after);
    } catch (err) {
      error.textContent = messageOf(err);
    }
  });
  email.focus();
}

function renderForgot() {
  document.title = `Forgot your password · ${APP_NAME}`;
  const email = h("input", { id: "email", type: "email", autocomplete: "username", spellcheck: "false", required: true });
  const error = h("p", { class: "form-error", role: "alert" });
  const submit = h("button", { class: "primary pressable", type: "submit" }, "Send me a link");
  const form = card(
    h("h1", {}, "Forgot your password"),
    h("p", { class: "muted" }, "We'll send a link to set a new one. It works once, for one hour."),
    h("label", { for: "email" }, "Email"),
    email,
    error,
    submit,
    h("p", { class: "small" }, h("a", { href: "#/login" }, "Back to sign in")),
  );
  onSubmit(form, submit, error, async () => {
    const address = email.value.trim();
    await api.requestReset(address);
    card(
      h("h1", {}, "Check your mail"),
      h("p", {}, `If ${address} has an account here, a link to set a new password is on its way. It works once, for one hour.`),
      h("p", { class: "muted small" }, `No mail? An admin of ${APP_NAME} can pass the link on to you.`),
      h("p", { class: "small" }, h("a", { href: "#/login" }, "Back to sign in")),
    );
  });
  email.focus();
}

async function renderLink(token: string) {
  document.title = APP_NAME;
  card(h("p", { class: "muted" }, "Checking the link…"));
  let info: LinkInfo;
  try {
    info = await api.link(token);
  } catch (err) {
    card(
      h("h1", {}, "This link doesn't work"),
      h("p", {}, messageOf(err)),
      h("p", { class: "small" }, h("a", { href: "#/forgot" }, "Ask for a new password"), " · ", h("a", { href: "#/login" }, "Sign in")),
    );
    return;
  }
  const title = info.purpose === "reset" ? "Choose a new password" : info.purpose === "invite" ? `Join ${info.instance}` : "Set up your account";
  document.title = `${title} · ${APP_NAME}`;
  const askName = info.purpose !== "reset";
  const name = h("input", { id: "name", type: "text", autocomplete: "name", value: info.name, maxlength: 200 });
  const password = h("input", { id: "password", type: "password", autocomplete: "new-password", minlength: MIN_PASSWORD, required: true });
  const again = h("input", { id: "again", type: "password", autocomplete: "new-password", required: true });
  const error = h("p", { class: "form-error", role: "alert" });
  const submit = h("button", { class: "primary pressable", type: "submit" }, info.purpose === "reset" ? "Save the new password" : "Save and sign in");
  const form = card(
    h("h1", {}, title),
    h("p", { class: "muted" }, "Account: ", h("strong", {}, info.email)),
    askName ? h("label", { for: "name" }, "Your name") : null,
    askName ? name : null,
    h("label", { for: "password" }, "Password"),
    password,
    h("p", { class: "muted small" }, `At least ${MIN_PASSWORD} characters. A few words in a row make a good one.`),
    h("label", { for: "again" }, "The same password again"),
    again,
    error,
    submit,
  );
  onSubmit(form, submit, error, async () => {
    if (password.value !== again.value) throw new ApiError(400, "mismatch", "The two passwords are different.");
    if (password.value.length < MIN_PASSWORD) throw new ApiError(400, "too_short", `Use at least ${MIN_PASSWORD} characters.`);
    await api.useLink(token, { password: password.value, ...(askName && name.value.trim() ? { name: name.value.trim() } : {}) });
    password.value = again.value = "";
    state.me = null;
    history.replaceState(null, "", "#/"); // the link is spent; keep it out of the address bar
    void render();
  });
  (askName && !info.name ? name : password).focus();
}

// --- connecting the CLI: OAuth in the browser ---

function lifetime(info: InstanceInfo | null): string {
  if (!info) return "until you sign it out.";
  const p = info.sessions.cli;
  return `until it goes ${p.idleDays} days unused (${p.maxDays} days at most), or until you sign it out.`;
}

/** "Connect the CLI of <machine>?": the person's yes or no goes back to the CLI waiting on their computer. */
async function renderAuthorize(q: URLSearchParams) {
  document.title = `Connect the CLI · ${APP_NAME}`;
  const machine = (q.get("machine") || "a computer").slice(0, 80);
  const info = await api.instance().catch(() => null);
  const error = h("p", { class: "form-error", role: "alert" });
  const connect = h("button", { class: "primary pressable", type: "submit" }, "Connect");
  const cancel = h("button", { class: "secondary pressable", type: "button" }, "Don't connect");
  const form = card(
    h("h1", {}, "Connect the CLI?"),
    h("p", {}, "The fontego command on ", h("strong", {}, machine), ` wants to work on ${APP_NAME} as `, h("strong", {}, state.me?.user.email ?? "you"), "."),
    h("p", { class: "muted small" }, `It will be able to do everything you can here, ${lifetime(info)} Only connect a computer you are using now.`),
    error,
    connect,
    cancel,
  );
  const answer = async (approve: boolean) => {
    const body: Record<string, string | boolean> = { approve };
    for (const k of ["client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "machine"]) {
      const v = q.get(k);
      if (v !== null) body[k] = v;
    }
    const { redirect } = await api.authorize(body);
    card(h("h1", {}, approve ? "Connected" : "Not connected"), h("p", {}, approve ? "You can go back to the terminal." : "The CLI was told no. You can close this page."));
    location.href = redirect;
  };
  onSubmit(form, connect, error, () => answer(true));
  cancel.addEventListener("click", () => answer(false).catch((err) => (error.textContent = messageOf(err))));
  connect.focus();
}

/** For a machine without a browser: type the code it shows, then connect it. */
function renderDevice(code: string) {
  document.title = `Connect a device · ${APP_NAME}`;
  const input = h("input", { id: "code", type: "text", autocomplete: "off", spellcheck: "false", value: code, required: true, placeholder: "ABCD-EFGH" });
  const error = h("p", { class: "form-error", role: "alert" });
  const submit = h("button", { class: "primary pressable", type: "submit" }, "Continue");
  const form = card(
    h("h1", {}, "Connect a device"),
    h("p", { class: "muted" }, "Type the code the terminal shows."),
    h("label", { for: "code" }, "Code"),
    input,
    error,
    submit,
  );
  onSubmit(form, submit, error, async () => {
    const typed = input.value.trim();
    const info = await api.deviceInfo(typed);
    const error2 = h("p", { class: "form-error", role: "alert" });
    const connect = h("button", { class: "primary pressable", type: "submit" }, "Connect");
    const cancel = h("button", { class: "secondary pressable", type: "button" }, "Don't connect");
    const instance = await api.instance().catch(() => null);
    const confirm = card(
      h("h1", {}, "Connect the CLI?"),
      h("p", {}, "The fontego command on ", h("strong", {}, info.machine), ` wants to work on ${APP_NAME} as `, h("strong", {}, state.me?.user.email ?? "you"), "."),
      h("p", { class: "muted small" }, `It will be able to do everything you can here, ${lifetime(instance)} Only connect it if you started this.`),
      error2,
      connect,
      cancel,
    );
    const decide = async (approve: boolean) => {
      await api.deviceDecide(typed, approve);
      card(h("h1", {}, approve ? "Connected" : "Not connected"), h("p", {}, approve ? `You can go back to ${info.machine}.` : "The terminal was told no."));
    };
    onSubmit(confirm, connect, error2, () => decide(true));
    cancel.addEventListener("click", () => decide(false).catch((err) => (error2.textContent = messageOf(err))));
    connect.focus();
  });
  input.focus();
}

// --- main loop ---

let shellReady = false;

async function render() {
  const route = parseRoute();
  setDrawer(false);
  if (route.name === "login") {
    if (route.code) {
      try {
        await api.signIn({ code: route.code });
        state.me = null;
        history.replaceState(null, "", `#${route.next ?? "/"}`);
        return render();
      } catch (e) {
        history.replaceState(null, "", "#/login");
        return renderLogin(e instanceof ApiError ? e.message : "Can't reach the server.");
      }
    }
    shellReady = false;
    return renderLogin();
  }
  if (route.name === "link" || route.name === "forgot") {
    shellReady = false;
    return route.name === "link" ? renderLink(route.token) : renderForgot();
  }
  if (route.name === "authorize" || route.name === "device") {
    shellReady = false;
    if (!state.me) {
      try {
        state.me = await api.me();
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return renderLogin(undefined, location.hash.replace(/^#/, ""));
        clear(appEl);
        return appEl.appendChild(errorPanel(e));
      }
    }
    return route.name === "authorize" ? renderAuthorize(route.query) : renderDevice(route.code);
  }
  if (!state.me) {
    try {
      state.me = await api.me();
      state.workspaces = await api.workspaces();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        shellReady = false;
        return renderLogin();
      }
      clear(appEl);
      return appEl.appendChild(errorPanel(e));
    }
  } else {
    api.workspaces().then((list) => {
      state.workspaces = list;
      renderSidebar(parseRoute());
    }, () => {});
  }
  if (!shellReady) {
    shell();
    shellReady = true;
  }
  renderSidebar(route);
  try {
    if (route.name === "home") renderHome(route.category);
    else if (route.name === "admin") {
      if (!state.me?.user.isAdmin) {
        clear(main);
        main.appendChild(h("div", { class: "panel" }, h("strong", {}, "Only server admins see this page.")));
      } else {
        open = null;
        await renderAdmin(
          {
            main,
            appName: APP_NAME,
            meEmail: state.me.user.email,
            refreshWorkspaces: async () => {
              state.workspaces = await api.workspaces();
              renderSidebar(parseRoute());
            },
          },
          route.tab,
        );
      }
    } else await renderWorkspace(route);
  } catch (e) {
    clear(main);
    main.appendChild(errorPanel(e));
  }
}

window.addEventListener("hashchange", () => void render());
void render();
