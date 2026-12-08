// The web app: a sidebar (jump to, the workspaces, activity, people, the pinned ones, admin, your account), and a main
// area with every workspace as a card, the open one, or one of those pages. Routes live in the URL hash, so Back,
// reload and shared links work.

import { MAX_TAGS, normalizeTag } from "../../core/src/tags.ts";
import { CLI_CLIENT_ID } from "../../core/src/sessions.ts";
import type { AuthorizationRequest, CategoriesResponse, FirstAdmin, InstanceInfo, LinkInfo, Me, OtherAccount, TemplateInfo, WorkspaceInfo } from "../../core/src/types.ts";
import { renderAccount } from "./account.ts";
import { renderActivity } from "./activity.ts";
import { renderAdmin } from "./admin.ts";
import { WORDMARK } from "./brand.ts";
import { api, ApiError } from "./api.ts";
import { append, clear, h, icon, workspaceIcon } from "./dom.ts";
import { hereMark, paintHere, setHereWorkspaces } from "./here.ts";
import { fileItems, openJump, type JumpItem } from "./jump.ts";
import { liveChanged, setLiveView, setPlace, startLive, stopLive, type LiveHooks } from "./live.ts";
import { forgetPeople, knownPeople, loadPeople, renderPeople, renderPerson } from "./people.ts";
import { forgetPrefs, pinned, refreshPrefs, usePrefs } from "./prefs.ts";
import { hrefs, parseRoute, type Route } from "./routes.ts";
import { button, categoryControl, cliLine, closePopover, messageOf as withHint, notFound, paintUpdated, plural, popoverOpen, roleSpan, sameDescription, setNotice, takeNotice, updatedLine, type Page } from "./ui.ts";
import { iconPicker, tagEditor, tagsInUse } from "./workspace/icon-tags.ts";
import { closeWorkspace, focusFiles, openFiles, renderWorkspace, upHref, type PageHost } from "./workspace/page.ts";
import { buildTree, type WorkspaceTree } from "./workspace/tree.ts";
import { LIFETIMES } from "./tokens.ts";

const appEl = document.getElementById("app")!;
const APP_NAME = appEl.dataset.name || "Fontego";
const APP_VERSION = appEl.dataset.version || "";

/** The name beside the mark: Fontego's wordmark, or as text the name a deployment gives itself */
function brandName(): Node {
  if (APP_NAME !== "Fontego") return document.createTextNode(APP_NAME);
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", WORDMARK.viewBox);
  svg.setAttribute("class", "wordmark");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Fontego");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", WORDMARK.d);
  path.setAttribute("fill", "currentColor");
  svg.appendChild(path);
  return svg;
}

interface State {
  me: Me | null;
  workspaces: WorkspaceInfo[];
  /** Server admins: the archived ones, which are in nobody's list */
  archived: WorkspaceInfo[];
  /** The instance's list of categories (fixed), or the ones in use */
  categories: CategoriesResponse;
  trees: Map<string, { head: string | null; tree: WorkspaceTree }>;
  /**
   * Whether the session's workspaces, categories and preferences came in. Connecting the CLI only needs to know who
   * is signed in; the next page loads the rest.
   */
  loaded: boolean;
}
const NO_CATEGORIES: CategoriesResponse = { fixed: false, categories: [] };
const state: State = { me: null, workspaces: [], archived: [], categories: NO_CATEGORIES, trees: new Map(), loaded: false };

const go = (href: string) => {
  if (location.hash === href) void render();
  else location.hash = href;
};

function sessionChanged(signal: AbortSignal, destination: string, replace = false) {
  stopLive();
  state.me = null;
  state.workspaces = [];
  state.archived = [];
  state.categories = NO_CATEGORIES;
  state.trees.clear();
  state.loaded = false;
  forgetPrefs();
  forgetPeople();
  closeWorkspace();
  if (signal.aborted) {
    // Re-read the session on the page now in use, without replaying a one-time login code.
    const route = parseRoute(location.hash);
    if (route.name !== "login" && route.name !== "link" && route.name !== "forgot") void render();
  } else if (replace) {
    history.replaceState(null, "", destination);
    void render();
  } else go(destination);
}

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
const menuButton = h("button", { class: "menu-button pressable", type: "button", "aria-label": "Show the menu", "aria-expanded": "false" }, icon("menu"));
const searchButton = h("button", { class: "menu-button search-button pressable", type: "button", "aria-label": "Jump to" }, icon("search"));
const topbar = h("header", { class: "topbar" }, menuButton, h("a", { class: "brand", href: "#/" }, h("img", { src: "/favicon.svg", alt: "", class: "brand-mark" }), brandName()), searchButton);
const scrim = h("div", { class: "scrim" });
const setDrawer = (open: boolean) => {
  document.body.classList.toggle("drawer-open", open);
  menuButton.setAttribute("aria-expanded", String(open));
};
menuButton.addEventListener("click", () => setDrawer(!document.body.classList.contains("drawer-open")));
scrim.addEventListener("click", () => setDrawer(false));
searchButton.addEventListener("click", () => jump());

function shell() {
  clear(appEl);
  // The routes live in the hash, so the link can't go to #main: it moves the focus there instead, URL and page as they are.
  const skip = h("a", { class: "skip", href: "#main" }, "Skip to content");
  skip.addEventListener("click", (ev) => {
    ev.preventDefault();
    main.focus();
    main.scrollIntoView({ block: "start" });
  });
  append(appEl, [skip, topbar, h("div", { class: "layout" }, sidebar, scrim, main)]);
}

const listed = () => [...state.workspaces, ...state.archived];
setHereWorkspaces(listed);
const findListed = (slug: string) => listed().find((w) => w.slug === slug);

// --- jump to: a workspace, a file of the open one, or a page ---

function jumpItems(): JumpItem[] {
  const items: JumpItem[] = listed().map((w) => ({
    group: "Workspaces",
    label: w.name,
    sub: w.archivedAt ? "Archived" : w.category,
    href: hrefs.workspace(w.slug),
    icon: "folder",
    workspaceIcon: w.icon,
    key: `${w.name} ${w.slug} ${w.category} ${w.tags.join(" ")}`,
  }));
  const open = openFiles();
  if (open) items.push(...fileItems(`Files in ${open.w.name}`, open.paths, open.href));
  const admin = !!state.me?.user.isAdmin;
  const pages: Array<[string, string] | null> = [
    ["Workspaces", hrefs.home()],
    ["Activity", hrefs.activity()],
    ["People", hrefs.people()],
    admin ? ["Admin", hrefs.admin()] : null,
    ["Your account", hrefs.account()],
    admin ? ["New workspace", hrefs.newWorkspace()] : null,
    admin ? ["Invite someone", hrefs.invite()] : null,
  ];
  for (const p of pages) if (p) items.push({ group: "Go to", label: p[0], href: p[1], icon: "chevron", key: p[0] });
  for (const p of knownPeople() ?? []) {
    if (p.status === "disabled") continue;
    items.push({ group: "People", label: p.name || p.email, sub: p.name ? p.email : undefined, href: hrefs.person(p.id), icon: "user", key: `${p.name} ${p.email}` });
  }
  return items;
}

function jump() {
  if (!state.me || !shellReady) return;
  setDrawer(false);
  const open = openJump(jumpItems, go);
  // The people come in a moment later the first time
  if (open && !knownPeople()) {
    void loadPeople()
      .then(() => open.refresh())
      .catch(() => {});
  }
}

// --- sidebar ---

function renderSidebar(route: Route) {
  clear(sidebar);
  const active = (cond: boolean) => (cond ? "page" : null);
  const pins = pinned()
    .map((slug) => listed().find((w) => w.slug === slug))
    .filter((w): w is WorkspaceInfo => !!w);
  const inPins = route.name === "workspace" && pins.some((w) => w.slug === route.slug);
  const jumpButton = h("button", { class: "jump pressable", type: "button" }, icon("search"), "Jump to…", h("span", { class: "kbd-hint" }, "Ctrl K"));
  jumpButton.addEventListener("click", () => jump());
  append(sidebar, [
    h("a", { class: "brand sidebar-brand", href: "#/" }, h("img", { src: "/favicon.svg", alt: "", class: "brand-mark" }), brandName()),
    jumpButton,
    h(
      "a",
      { class: "nav-item pressable", href: hrefs.home(), "aria-current": active(route.name === "home" || (route.name === "workspace" && !inPins)) },
      "Workspaces",
      h("span", { class: "count" }, String(state.workspaces.length)),
    ),
    h("a", { class: "nav-item pressable", href: hrefs.activity(), "aria-current": active(route.name === "activity") }, "Activity"),
    h("a", { class: "nav-item pressable", href: hrefs.people(), "aria-current": active(route.name === "people" || route.name === "person") }, "People"),
    h(
      "section",
      { class: "nav-group" },
      h("span", { class: "nav-category plain" }, "Pinned"),
      pins.length
        ? pins.map((w) =>
            h(
              "a",
              { class: "nav-item pressable", href: hrefs.workspace(w.slug), "aria-current": active(route.name === "workspace" && route.slug === w.slug) },
              w.icon ? workspaceIcon(w.icon, "ws-icon nav-icon") : null,
              h("span", { class: "nav-name" }, w.name),
              hereMark("pin", w.slug),
            ),
          )
        : h("p", { class: "muted small side-empty" }, "Pin a workspace to keep it here."),
    ),
    state.me?.user.isAdmin
      ? h("a", { class: "nav-item admin-link pressable", href: hrefs.admin(), "aria-current": active(route.name === "admin") }, "Admin")
      : null,
    h(
      "footer",
      { class: "sidebar-footer" },
      h("div", { class: "who" }, h("strong", {}, state.me?.user.name || state.me?.user.email || ""), state.me?.user.name ? h("span", {}, state.me.user.email) : null),
      h("a", { class: "link-button pressable", href: hrefs.account(), "aria-current": active(route.name === "account") }, "Your account"),
      signOutButton(),
      h("span", { class: "version" }, APP_VERSION ? `v${APP_VERSION}` : ""),
    ),
  ]);
}

/**
 * Sign out, and only then go to the sign-in page: until the server has closed the session it is still open, so a
 * failure (no connection) says so here and the button stays to try again. A 401 means it had ended already.
 */
function signOutButton(): HTMLElement {
  const failed = h("p", { class: "form-error sign-out-error", role: "alert" });
  const button = h("button", { class: "link-button pressable", type: "button" }, "Sign out");
  button.addEventListener("click", async () => {
    button.disabled = true;
    failed.textContent = "";
    try {
      await api.signOut();
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) {
        failed.textContent = `Couldn't sign out (${e instanceof Error ? e.message : String(e)}): you are still signed in here. Try again.`;
        button.disabled = false;
        return;
      }
    }
    // The sidebar outlives a navigation, so the signal is the one in force when the button is pressed.
    sessionChanged(navigation?.signal ?? new AbortController().signal, "#/login");
  });
  return h("div", { class: "sign-out" }, button, failed);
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

// --- home: every workspace as a card, by category ---

function workspaceCard(w: WorkspaceInfo): HTMLElement {
  return h(
    "a",
    { class: `card pressable${w.archivedAt ? " is-archived" : ""}`, href: hrefs.workspace(w.slug) },
    h(
      "div",
      { class: "card-top" },
      h("h2", {}, w.icon ? workspaceIcon(w.icon, "ws-icon card-icon") : null, h("span", {}, w.name)),
      w.archivedAt ? h("span", { class: "chip" }, "Archived") : w.category ? h("span", { class: "chip" }, w.category) : null,
    ),
    h("p", { class: "card-desc" }, w.description || "No description yet."),
    cardTags(w),
    hereMark("card", w.slug),
    h("div", { class: "card-meta" }, updatedLine(w, "Empty"), roleSpan(w.role)),
  );
}

/** A card's tags: the first four, then how many more (named when the pointer rests on it) */
function cardTags(w: WorkspaceInfo): HTMLElement | null {
  if (!w.tags.length) return null;
  const rest = w.tags.slice(CARD_TAGS);
  return h(
    "p",
    { class: "card-tags" },
    w.tags.slice(0, CARD_TAGS).map((t) => h("span", { class: "tag" }, t)),
    rest.length ? h("span", { class: "tag more", title: rest.join(", ") }, `+${rest.length}`) : null,
  );
}
const CARD_TAGS = 4;

/** A tag as the API keeps it, or as typed when it can't be one (so it matches nothing) */
const keptTag = (t: string) => {
  const n = normalizeTag(t);
  return "tag" in n ? n.tag : t;
};

/** The tags of these workspaces, the most used first (by name when as many), each with how many have it */
function tagCounts(list: WorkspaceInfo[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const w of list) for (const t of w.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || byName(a[0], b[0]));
}

/** Whether the home's row of tags shows them all, once someone asked for the rest */
let allTagsShown = false;

/**
 * The categories of these workspaces in the order the home shows them: the instance's list first, in its order, then
 * any a workspace kept from before the list, by name.
 */
function categoryOrder(list: WorkspaceInfo[]): string[] {
  const used = new Set(list.map((w) => w.category).filter(Boolean));
  const listed = state.categories.fixed ? state.categories.categories.map((c) => c.name).filter((c) => used.has(c)) : [];
  return [...listed, ...[...used].filter((c) => !listed.includes(c)).sort(byName)];
}

/** What is typed in the home's filter, kept while moving between categories */
let homeQuery = "";
let newOpen = false;

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });

/** The templates a new workspace can start from, read each time the form opens (server admins only) */
let templates: TemplateInfo[] | null = null;

function newWorkspaceForm(notice: HTMLElement): HTMLElement {
  const slugify = (s: string) =>
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
  let touched = false;
  const name = h("input", { id: "new-name", name: "name", autocomplete: "off" });
  const slug = h("input", { id: "new-slug", name: "slug", autocomplete: "off", spellcheck: "false", placeholder: "lowercase-and-dashes", required: true });
  const { control: category, extra: cats } = categoryControl("new-cat", state.categories, null);
  const description = h("input", { id: "new-desc", name: "description", autocomplete: "off" });
  // A template that can't be used (its file is wrong) isn't offered; doctor names it
  const usable = (templates ?? []).filter((t) => !t.problem);
  const template = h(
    "select",
    { id: "new-tpl", name: "template" },
    h("option", { value: "" }, "Empty"),
    usable.map((t) => h("option", { value: t.name }, t.description ? `${t.name} · ${t.description}` : t.name)),
  );
  // Its icon and tags start as the chosen template's, which shows them; a template change brings its own unless they
  // were changed here. They go to the API (and the CLI line) only when they differ from the template's.
  const chosen = () => usable.find((x) => x.name === template.value) ?? null;
  const base = (t = chosen()) => ({ icon: t?.icon ?? null, tags: t?.tags ?? [] });
  const icon = iconPicker("new", null, () => sync());
  const tags = tagEditor("new", [], tagsInUse([...state.workspaces, ...state.archived]), () => sync());
  const sameTags = (a: string[], b: string[]) => a.join(",") === b.join(",");
  const differs = () => {
    const b = base();
    return { icon: icon.value() !== b.icon, tags: !sameTags(tags.list, b.tags) };
  };
  // Besides its files, icon and tags: the line of its top folders
  const brings = h("p", { class: "template-brings" });
  const showBrings = () => {
    const t = chosen();
    clear(brings);
    brings.hidden = !t?.folders;
    if (t?.folders) brings.append(`${t.name} also brings a line for ${plural(t.folders, "top folder")}.`);
  };
  const cli = cliLine("fontego workspace create ID");
  const quote = (s: string) => `"${s.replace(/(["\\$`])/g, "\\$1")}"`;
  const sync = () => {
    const parts = [`fontego workspace create ${slug.value.trim() || "ID"}`];
    if (name.value.trim()) parts.push(`--name ${quote(name.value.trim())}`);
    if (category.value.trim()) parts.push(`--category ${quote(category.value.trim())}`);
    if (description.value.trim()) parts.push(`--description ${quote(description.value.trim())}`);
    if (template.value) parts.push(`--template ${template.value}`);
    const d = differs();
    if (d.icon) parts.push(`--icon ${icon.value() ?? "none"}`);
    if (d.tags) parts.push(`--tags ${quote(tags.list.join(", "))}`);
    clear(cli);
    append(cli, ["In the terminal: ", h("code", {}, parts.join(" "))]);
  };
  name.addEventListener("input", () => {
    if (!touched) slug.value = slugify(name.value);
    sync();
  });
  slug.addEventListener("input", () => {
    touched = true;
    sync();
  });
  category.addEventListener("input", sync);
  category.addEventListener("change", sync);
  description.addEventListener("input", sync);
  let was = base();
  template.addEventListener("change", () => {
    const next = base();
    if (icon.value() === was.icon) icon.set(next.icon);
    if (sameTags(tags.list, was.tags)) tags.set(next.tags);
    was = next;
    showBrings();
    sync();
  });
  showBrings();
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Create");
  const failed = (content: string) => {
    clear(notice);
    notice.appendChild(h("div", { class: "notice fail", role: "status" }, content));
  };
  const form = h(
    "form",
    { class: "new-ws-form" },
    h(
      "div",
      { class: "inline-form" },
      h("label", { for: "new-name" }, "Name", name),
      h("label", { for: "new-slug" }, "Id", slug),
      h("label", { for: "new-cat" }, "Category", category, cats),
      h("label", { for: "new-desc" }, "Description", description),
      usable.length ? h("label", { for: "new-tpl" }, "Template", template) : null,
    ),
    icon.row,
    tags.row,
    h("div", { class: "new-ws-end" }, submit),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!tags.addTyped()) return;
    if (tags.list.length > MAX_TAGS) return failed(`A workspace takes up to ${MAX_TAGS} tags, and these are ${tags.list.length}. Take some away.`);
    submit.disabled = true;
    const id = slug.value.trim();
    const d = differs();
    try {
      const w = await api.admin.createWorkspace({
        slug: id,
        ...(name.value.trim() ? { name: name.value.trim() } : {}),
        ...(category.value.trim() ? { category: category.value.trim() } : {}),
        ...(description.value.trim() ? { description: description.value.trim() } : {}),
        ...(template.value ? { template: template.value } : {}),
        ...(d.icon ? { icon: icon.value() } : {}),
        ...(d.tags ? { tags: [...tags.list] } : {}),
      });
      newOpen = false;
      templates = null;
      // Gone to another page meanwhile: it stays open, and the new workspace comes into the list and the sidebar
      if (parseRoute(location.hash).name !== "home") return void (await catchUp());
      await refreshWorkspaces().catch(() => {});
      setNotice({ ok: true, content: `Workspace ${w.slug} created; you are its admin.` });
      go(hrefs.workspace(w.slug));
    } catch (err) {
      submit.disabled = false;
      if (parseRoute(location.hash).name !== "home") return setNotice({ ok: false, content: withHint(err) });
      failed(withHint(err));
    }
  });
  sync();
  return h(
    "section",
    { class: "admin-section new-ws" },
    h("h2", {}, "New workspace"),
    h("p", { class: "muted small" }, usable.length ? "It starts empty or from a template, with you as its admin. Add people from its Access tab." : "It starts empty, with you as its admin. Add people from its Access tab."),
    form,
    brings,
    cli,
  );
}

async function renderHome(route: Extract<Route, { name: "home" }>, signal: AbortSignal) {
  closeWorkspace();
  const admin = !!state.me?.user.isAdmin;
  if (admin) {
    await allWorkspaces();
    if (signal.aborted) return;
    renderSidebar(route);
  }
  if (route.newOpen && admin) newOpen = true;
  if (admin && newOpen && !templates) {
    // Read when the form opens and kept while it stays open; closing it forgets them
    // Without them the form still works: empty only
    templates = await api.admin.templates(signal).then((r) => r.templates).catch(() => null);
    if (signal.aborted) return;
  }
  const live = state.workspaces;
  const archived = admin ? state.archived : [];
  const cats = categoryOrder(live);
  const category = route.archived ? (archived.length ? "archived" : "all") : route.category !== null && cats.includes(route.category) ? route.category : "all";
  const poolOf = (key: string) => (key === "archived" ? archived : key === "all" ? live : live.filter((w) => w.category === key));
  const wanted = [...new Set(route.tags.map(keptTag))];
  // Where a category chip goes: that category, keeping the tags marked that some of its workspaces have
  const hrefFor = (key: string, tags = wanted) => {
    const there = new Set(poolOf(key).flatMap((w) => w.tags));
    const keep = tags.filter((t) => there.has(t));
    return hrefs.list({ category: key === "all" || key === "archived" ? null : key, archived: key === "archived", tags: keep });
  };
  document.title = `Workspaces · ${APP_NAME}`;

  const filter = h("input", { class: "filter", type: "search", id: "home-filter", placeholder: "Filter by name, text or tag", "aria-label": "Filter workspaces", autocomplete: "off", value: homeQuery });
  const chip = (key: string, label: string, n: number, href: string) =>
    h("button", { class: "cat pressable", type: "button", "aria-pressed": String(category === key), onclick: () => go(href) }, label, h("span", { class: "n" }, String(n)));
  const chips = h(
    "div",
    { class: "cat-filter", role: "group", "aria-label": "Category" },
    chip("all", "All", live.length, hrefFor("all")),
    cats.map((c) => chip(c, c, live.filter((w) => w.category === c).length, hrefFor(c))),
    archived.length ? chip("archived", "Archived", archived.length, hrefFor("archived")) : null,
  );
  // The tags of what this category shows; several marked show the workspaces that have them all
  const counts = tagCounts(poolOf(category));
  const limit = matchMedia("(max-width: 640px)").matches ? 6 : 12;
  const cut = counts.length > limit && !allTagsShown;
  const shownTags: Array<[string, number]> = [
    ...(cut ? counts.filter(([t], i) => i < limit || wanted.includes(t)) : counts),
    // One marked in the address that none of them has: shown, so it can be unmarked
    ...wanted.filter((t) => !counts.some(([c]) => c === t)).map((t): [string, number] => [t, 0]),
  ];
  const toggled = (t: string) => (wanted.includes(t) ? wanted.filter((x) => x !== t) : [...wanted, t]);
  const tagRow = shownTags.length
    ? h(
        "div",
        { class: "tag-filter", role: "group", "aria-label": "Tags" },
        h("span", { class: "label" }, "Tags"),
        shownTags.map(([t, n]) =>
          h("button", { class: "cat tag-chip pressable", type: "button", "aria-pressed": String(wanted.includes(t)), onclick: () => go(hrefFor(category, toggled(t))) }, t, h("span", { class: "n" }, String(n))),
        ),
        cut
          ? h("button", { class: "link-button pressable", type: "button", onclick: () => { allTagsShown = true; void renderHome(route, signal); } }, `+${counts.filter(([t], i) => i >= limit && !wanted.includes(t)).length} more`)
          : null,
        wanted.length ? h("button", { class: "link-button pressable", type: "button", onclick: () => go(hrefFor(category, [])) }, "Clear") : null,
      )
    : null;
  const results = h("div", {});
  const draw = () => {
    clear(results);
    const terms = homeQuery.toLowerCase().split(/\s+/).filter(Boolean);
    const pool = poolOf(category).filter((w) => wanted.every((t) => w.tags.includes(t)));
    const shown = pool.filter((w) => terms.every((t) => `${w.name} ${w.slug} ${w.description} ${w.category} ${w.tags.join(" ")}`.toLowerCase().includes(t)));
    if (!shown.length) {
      const where = `${wanted.length ? ` with ${wanted.join(" and ")}` : ""}${category === "all" ? "" : ` in ${category === "archived" ? "Archived" : category}`}`;
      results.appendChild(
        h(
          "div",
          { class: "panel" },
          h("strong", {}, "No workspace matches the filter"),
          h("p", { class: "muted" }, `Nothing matches${homeQuery ? ` “${homeQuery}”` : ""}${where}.`),
          h(
            "p",
            {},
            button("Clear the filter", () => {
              homeQuery = filter.value = "";
              if (category === "all" && !wanted.length) draw();
              else go(hrefs.home());
              filter.focus();
            }),
          ),
        ),
      );
      return;
    }
    const all: Array<[string | null, WorkspaceInfo[]]> = [...cats.map((c): [string, WorkspaceInfo[]] => [c, shown.filter((w) => w.category === c)]), ["Other", shown.filter((w) => !w.category)]];
    const groups = category === "all" ? all.filter(([, l]) => l.length) : [[null, shown] as [string | null, WorkspaceInfo[]]];
    // With no categories at all, one plain grid
    if (groups.length === 1 && groups[0]![0] === "Other") groups[0]![0] = null;
    append(
      results,
      groups.map(([c, l]) =>
        h(
          "section",
          { class: "cat-group", "aria-label": c ?? "Workspaces" },
          c ? h("h2", { class: "group-title" }, c, h("span", {}, String(l.length))) : null,
          h("div", { class: "cards" }, l.map(workspaceCard)),
        ),
      ),
    );
  };
  filter.addEventListener("input", () => {
    homeQuery = filter.value;
    draw();
  });
  draw();

  const notice = h("div", {});
  const n = takeNotice();
  if (n) notice.appendChild(n);
  const toggle = admin
    ? button(newOpen ? "Close" : "New workspace", () => {
        newOpen = !newOpen;
        templates = null;
        if (route.newOpen) go(hrefs.home());
        else void renderHome(route, signal);
      }, newOpen ? "" : "primary-small")
    : null;
  clear(main);
  append(main, [
    h(
      "div",
      { class: "page-head" },
      h("div", {}, h("h1", {}, "Workspaces"), h("p", { class: "muted" }, plural(live.length, "workspace"), hereMark("count"))),
      h("div", { class: "head-tools" }, live.length + archived.length > 1 ? filter : null, toggle),
    ),
    notice,
    admin && newOpen ? newWorkspaceForm(notice) : null,
    live.length || archived.length
      ? [live.length > 1 || archived.length ? chips : null, tagRow, results]
      : h(
          "div",
          { class: "panel empty" },
          h("strong", {}, "No workspaces here yet"),
          admin
            ? h("p", {}, "Create one with New workspace, or with ", h("code", {}, "fontego workspace create ID"), ".")
            : h("p", {}, "Ask an admin to add you to a workspace."),
        ),
  ]);
  if (admin && newOpen) document.getElementById("new-name")?.focus();
  // Changes come in by themselves: each card's last change in its place; a new list draws the page again, as it was.
  setLiveView((c) => {
    if (c.list) void redraw();
    else paintUpdated(main, findListed);
  });
}

// --- one workspace ---

/**
 * A workspace's files at the head the page knows, asked for at that commit, so the tree is that revision's whatever
 * came in meanwhile (that change comes by itself) and the files read at it match. With no head it has no files yet.
 */
async function getTree(slug: string, head: string | null, signal: AbortSignal) {
  const cached = state.trees.get(slug);
  if (cached && cached.head === head) return cached.tree;
  const tree = buildTree(head ? (await api.tree(slug, head, signal)).entries : []);
  signal.throwIfAborted();
  state.trees.set(slug, { head, tree });
  return tree;
}

const page: PageHost = {
  main,
  appName: APP_NAME,
  me: () => state.me!,
  workspaces: () => state.workspaces,
  find: findListed,
  categories: () => state.categories,
  navigate: go,
  render: async () => {
    await render();
  },
  refreshWorkspaces: () => refreshWorkspaces(),
  catchUp: () => catchUp(),
  renderSidebar: () => renderSidebar(parseRoute(location.hash)),
  errorPanel,
  getTree,
  dropTree: (slug) => state.trees.delete(slug),
};

// --- keys: Jump to (Ctrl K), find (/), up a folder (Backspace), close (Escape) ---

document.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
    if (!state.me || !shellReady) return;
    e.preventDefault();
    return jump();
  }
  const typing = !!t.closest?.("input, textarea, select, [contenteditable]");
  const dialog = !!document.querySelector("dialog[open]");
  if (e.key === "Escape") {
    if (popoverOpen()) closePopover();
    setDrawer(false);
    return;
  }
  if (typing || dialog || e.ctrlKey || e.metaKey || e.altKey) return;
  const route = parseRoute(location.hash);
  if (e.key === "/") {
    const home = document.getElementById("home-filter") ?? document.getElementById("people-filter");
    if (route.name === "workspace") {
      e.preventDefault();
      focusFiles();
    } else if (home) {
      e.preventDefault();
      home.focus();
    }
  } else if (e.key === "Backspace" && route.name === "workspace") {
    // Up one folder, as in a file manager
    const up = upHref();
    if (up) {
      e.preventDefault();
      go(up);
    }
  }
});

// --- sign in, forgotten passwords and one-time links ---

/** Same minimum as the server (MIN_PASSWORD in core); the server checks it too. */
const MIN_PASSWORD = 8;

const brandRow = () => h("div", { class: "brand" }, h("img", { src: "/favicon.svg", alt: "", class: "brand-mark" }), brandName());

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
function renderLogin(signal: AbortSignal, message?: string, next?: string) {
  document.title = `Sign in · ${APP_NAME}`;
  const email = h("input", { id: "email", type: "email", autocomplete: "username", spellcheck: "false", required: true });
  const password = h("input", { id: "password", type: "password", autocomplete: "current-password", required: true });
  const error = h("p", { class: "form-error", role: "alert" }, message ?? "");
  const submit = h("button", { class: "primary pressable", type: "submit" }, "Sign in");
  const form = card(
    h("h1", {}, "Sign in"),
    h("label", { for: "email" }, "Email"),
    email,
    h("label", { for: "password" }, "Password"),
    password,
    error,
    submit,
    h("p", { class: "small" }, h("a", { href: "#/forgot" }, "Forgot your password?")),
    h("p", { class: "small muted" }, "From a computer where you are signed in, ", h("code", {}, "fontego open"), " opens this page already signed in."),
  );
  const after = next ? `#${next}` : "#/";
  onSubmit(form, submit, error, async () => {
    await api.signIn({ email: email.value.trim(), password: password.value });
    password.value = "";
    sessionChanged(signal, after);
  });
  email.focus();
  // A server nobody can sign in to yet says why, and where its admin's link is (installed with no terminal at hand)
  api
    .instance(signal)
    .then((info) => {
      if (!info.firstAdmin || signal.aborted) return;
      form.querySelector("h1")!.after(firstAdminNotice(info.firstAdmin));
    })
    .catch(() => {});
}

function firstAdminNotice(why: FirstAdmin): HTMLElement {
  const code = (text: string) => h("code", {}, text);
  return why === "missing"
    ? h(
        "div",
        { class: "notice", role: "note", id: "first-admin" },
        h("p", {}, h("strong", {}, "This server has no admin yet.")),
        h("p", { class: "small" }, "Whoever runs it names one: ", code("FONTEGO_INIT_ADMIN"), " set to the admin's email, then a restart, and the server's log shows a link to choose the password. Or, on the server: ", code("fontego-server init EMAIL"), "."),
      )
    : h(
        "div",
        { class: "notice", role: "note", id: "first-admin" },
        h("p", {}, h("strong", {}, "Waiting for its first admin.")),
        h("p", { class: "small" }, "Nobody has chosen a password here yet. The admin's link to choose one is in the server's log, from when it was set up, and in their mail if the server sends mail."),
        h("p", { class: "small muted" }, "Lost it? When the server names its admin in ", code("FONTEGO_INIT_ADMIN"), ", starting it again prints a new one. Otherwise, on the server: ", code("fontego-server admin-link EMAIL"), "."),
      );
}

/**
 * A link from `fontego open` with a code of someone else than who this browser is signed in as: the person chooses.
 * Another site could have made the link with a code of its own author, to have what they do next land in that
 * account; so the browser stays as it is unless they say otherwise.
 */
function renderSwitch(code: string, next: string | null | undefined, who: OtherAccount, signal: AbortSignal) {
  document.title = `Switch account? · ${APP_NAME}`;
  const error = h("p", { class: "form-error", role: "alert" });
  const stay = h("button", { class: "primary pressable", type: "submit" }, `Stay as ${who.signedIn.email}`);
  const change = h("button", { class: "secondary pressable", type: "button" }, `Sign in as ${who.code.email}`);
  const form = card(
    h("h1", {}, "Switch account?"),
    h("p", {}, "This link signs this browser in as ", h("strong", {}, h("bdi", {}, who.code.name || who.code.email)), ` (${who.code.email}). It is signed in as `, h("strong", {}, h("bdi", {}, who.signedIn.name || who.signedIn.email)), ` (${who.signedIn.email}).`),
    h("p", { class: "muted small" }, "Only switch if you just ran fontego open as that person. A link from someone else can sign you in as them, so that what you do next lands in their account."),
    error,
    stay,
    change,
  );
  onSubmit(form, stay, error, async () => go(`#${next ?? "/"}`));
  change.addEventListener("click", () =>
    api
      .signIn({ code, switchAccount: true })
      .then(() => sessionChanged(signal, `#${next ?? "/"}`, true))
      .catch((err) => (error.textContent = messageOf(err))),
  );
  stay.focus();
}

function renderForgot(signal: AbortSignal) {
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
    if (signal.aborted) return;
    card(
      h("h1", {}, "Check your mail"),
      h("p", {}, `If ${address} has an account here, a link to set a new password is on its way. It works once, for one hour.`),
      h("p", { class: "muted small" }, `No mail? An admin of ${APP_NAME} can pass the link on to you.`),
      h("p", { class: "small" }, h("a", { href: "#/login" }, "Back to sign in")),
    );
  });
  email.focus();
}

async function renderLink(token: string, signal: AbortSignal) {
  document.title = APP_NAME;
  card(h("p", { class: "muted" }, "Checking the link…"));
  let info: LinkInfo;
  try {
    info = await api.link(token, signal);
  } catch (err) {
    if (signal.aborted) return;
    card(
      h("h1", {}, "This link doesn't work"),
      h("p", {}, messageOf(err)),
      h("p", { class: "small" }, h("a", { href: "#/forgot" }, "Ask for a new password"), " · ", h("a", { href: "#/login" }, "Sign in")),
    );
    return;
  }
  if (signal.aborted) return;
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
    sessionChanged(signal, "#/", true); // replace the spent link in the address bar
  });
  (askName && !info.name ? name : password).focus();
}

// --- connecting the CLI: OAuth in the browser ---

function lifetime(info: InstanceInfo | null): string {
  if (!info) return "until you sign it out.";
  const p = info.sessions.cli;
  return `until it goes ${p.idleDays} days unused (${p.maxDays} days at most), or until you sign it out.`;
}

/** What of a request goes back to the server with the person's answer: the standard's fields, and the CLI's machine */
const REQUEST_FIELDS = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource", "machine"];
const requestOf = (q: URLSearchParams): Record<string, string> => Object.fromEntries(REQUEST_FIELDS.flatMap((k) => (q.get(k) === null ? [] : [[k, q.get(k)!]])));

/** The person said yes or no: the page says so, then sends the browser back to the client, which waits for it. */
function goBack(redirect: string, title: string, text: Array<string | Node>, signal: AbortSignal) {
  if (!signal.aborted) card(h("h1", {}, title), h("p", {}, ...text));
  // The client waits for the answer even if the person has since left the page
  location.href = redirect;
}

/**
 * Someone asks to connect: the CLI of a machine ("Connect the CLI?"), or an app through OAuth (renderAppAuthorize).
 * The person's yes or no goes back to whoever asked.
 */
async function renderAuthorize(q: URLSearchParams, signal: AbortSignal) {
  if (q.get("client_id") !== CLI_CLIENT_ID) return renderAppAuthorize(q, signal);
  document.title = `Connect the CLI · ${APP_NAME}`;
  const machine = (q.get("machine") || "a computer").slice(0, 80);
  const info = await api.instance(signal).catch(() => null);
  if (signal.aborted) return;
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
    const { redirect } = await api.authorize(requestOf(q), { approve });
    goBack(redirect, approve ? "Connected" : "Not connected", [approve ? "You can go back to the terminal." : "The CLI was told no. You can close this page."], signal);
  };
  onSubmit(form, connect, error, () => answer(true));
  cancel.addEventListener("click", () => answer(false).catch((err) => (error.textContent = messageOf(err))));
  connect.focus();
}

/**
 * An app asks to connect through OAuth (an MCP client such as claude.ai): who it is (first the host its document is
 * on, the part that was checked, then the name it gives itself), where the answer goes back (with a warning for an app on this
 * computer, or one that goes back somewhere else than where it comes from), as whom, and what the person gives it:
 * which workspaces (no default: it is the choice that matters), whether it also writes (only reading to start with,
 * as a token; writing only when it asks), and until when. Never remembered: each connection asks again.
 */
async function renderAppAuthorize(q: URLSearchParams, signal: AbortSignal) {
  document.title = `Connect an app · ${APP_NAME}`;
  const fields = requestOf(q);
  let req: AuthorizationRequest;
  try {
    // Each field once (RFC 6749 §3.1): a request that says two things is never read as one of them
    const repeated = REQUEST_FIELDS.find((k) => q.getAll(k).length > 1);
    if (repeated) throw new ApiError(400, "invalid_request", `The request names ${repeated} more than once, so it can’t be trusted.`);
    req = await api.authorization(new URLSearchParams(fields), signal);
  } catch (e) {
    if (signal.aborted) return;
    // A client or an address back that isn't its own hears nothing; anything else, the app hears back where it asked
    const back = e instanceof ApiError ? (e.details as { redirect?: string } | undefined)?.redirect : undefined;
    const form = card(
      h("h1", {}, "This app can’t connect"),
      h("p", {}, messageOf(e)),
      back
        ? h("p", { class: "muted small" }, "The app is told why when you go back to it.")
        : h("p", { class: "muted small" }, "Nothing was sent back to it. If you were connecting an app, tell whoever makes it. You can close this page."),
      back ? h("a", { class: "secondary pressable", href: back }, "Go back to the app") : null,
    );
    form.classList.add("wide");
    return;
  }
  if (signal.aborted) return;
  const { client, redirect } = req;
  const host = (text: string) => h("strong", { class: "app-host" }, text);
  const radio = (group: string, value: string, label: string, checked = false) => h("label", {}, h("input", { type: "radio", name: group, value, checked }), label);
  const boxes = h(
    "div",
    { class: "sub", hidden: true },
    ...req.workspaces.map((w) => h("label", {}, h("input", { type: "checkbox", name: "ws", value: w.slug }), w.name || w.slug)),
  );
  const reach = h(
    "fieldset",
    { class: "choices", id: "app-ws", "aria-labelledby": "app-ws-l" },
    radio("app-ws", "all", "All your workspaces, also the ones you join later"),
    radio("app-ws", "some", "Only these:"),
    boxes,
  );
  // Only reading to start with, as a token: writing is the person's choice, and only when the app asks for it
  const access = h(
    "fieldset",
    { class: "choices", id: "app-access", "aria-labelledby": "app-access-l" },
    radio("app-access", "read", "Read only", true),
    req.asks === "write" ? radio("app-access", "write", "Read and write") : null,
  );
  const days = h("select", { id: "app-days" }, ...LIFETIMES.map(([n, label]) => h("option", { value: String(n), selected: n === req.days.default }, label)));
  const chosen = (group: HTMLElement) => group.querySelector<HTMLInputElement>("input[type=radio]:checked")?.value ?? null;
  reach.addEventListener("change", () => (boxes.hidden = chosen(reach) !== "some"));
  const error = h("p", { class: "form-error", role: "alert" });
  const allow = h("button", { class: "primary pressable", type: "submit" }, "Allow");
  const deny = h("button", { class: "secondary pressable", type: "button" }, "Don’t allow");
  const where = redirect.loopback
    ? h(
        "div",
        { class: "notice" },
        h("p", {}, "It runs on this computer: your answer goes back to ", h("code", {}, redirect.host), ". Any program here could ask with this name, so allow it only if you just started it."),
      )
    : redirect.sameHost
      ? h("p", { class: "muted small" }, "Your answer goes back to ", host(redirect.host), ". Allow it only if you just started connecting it from there.")
      : h("div", { class: "notice" }, h("p", {}, "It comes from ", host(client.host), " but your answer goes to ", host(redirect.host), ". Allow it only if you know both."));
  const form = card(
    h("h1", {}, `Connect an app to ${APP_NAME}?`),
    h(
      "p",
      {},
      "An app from ",
      host(client.host),
      ", which calls itself ",
      h("strong", {}, h("bdi", {}, client.name)),
      `, wants to work on ${APP_NAME} as `,
      h("strong", {}, state.me?.user.email ?? "you"),
      ", through MCP.",
    ),
    where,
    h("label", { id: "app-ws-l" }, "Workspaces"),
    reach,
    h("label", { id: "app-access-l" }, "Access"),
    access,
    h(
      "p",
      { class: "muted small" },
      req.asks === "write"
        ? "Even with write, it never manages a workspace, changes its protected files (AGENTS.md, skills…), your account or the server. Of the people here, it sees only those in its workspaces."
        : "It asks only to read. It never manages a workspace, your account or the server. Of the people here, it sees only those in its workspaces.",
    ),
    h("label", { for: "app-days" }, "Ends in"),
    days,
    error,
    h("div", { class: "consent-actions" }, allow, deny),
    h("p", { class: "muted small" }, "You can disconnect it at any time in Your account, or with ", h("code", {}, "fontego account apps disconnect ID"), "."),
  );
  form.classList.add("wide");
  onSubmit(form, allow, error, async () => {
    const which = chosen(reach);
    const ticked = [...boxes.querySelectorAll<HTMLInputElement>("input:checked")].map((b) => b.value);
    if (!which) throw new ApiError(400, "choose", "Say which workspaces it reaches: all of yours, or only some.");
    if (which === "some" && !ticked.length) throw new ApiError(400, "choose", "Tick at least one workspace, or choose all of yours.");
    const { redirect: back } = await api.authorize(fields, {
      approve: true,
      ...(which === "all" ? { all: true as const } : { workspaces: ticked }),
      access: chosen(access) === "write" ? "write" : "read",
      expiresInDays: Number(days.value),
    });
    goBack(back, "Connected", [h("bdi", {}, client.name), ` can now use ${APP_NAME}. Going back to `, redirect.loopback ? "the app" : host(redirect.host), "…"], signal);
  });
  deny.addEventListener("click", async () => {
    deny.disabled = true;
    try {
      const { redirect: back } = await api.authorize(fields, { approve: false });
      goBack(back, "Not connected", [h("bdi", {}, client.name), " was told no. You can close this page."], signal);
    } catch (err) {
      error.textContent = messageOf(err);
      deny.disabled = false;
    }
  });
}

/** For a machine without a browser: type the code it shows, then connect it. */
function renderDevice(code: string, signal: AbortSignal) {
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
    const info = await api.deviceInfo(typed, signal);
    if (signal.aborted) return;
    const error2 = h("p", { class: "form-error", role: "alert" });
    const connect = h("button", { class: "primary pressable", type: "submit" }, "Connect");
    const cancel = h("button", { class: "secondary pressable", type: "button" }, "Don't connect");
    const instance = await api.instance(signal).catch(() => null);
    if (signal.aborted) return;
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
      if (signal.aborted) return;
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
let navigation: AbortController | undefined;
/** The workspace of the page drawn last, if it was one: moving inside it doesn't read the list again */
let lastWorkspace: string | null = null;

/** Every workspace this person sees; a server admin's list also has the archived ones, which are in nobody's list */
async function allWorkspaces(): Promise<WorkspaceInfo[]> {
  if (state.me?.user.isAdmin) {
    const all = await api.admin.workspaces().catch(() => null);
    if (all) state.archived = all.filter((w) => w.archivedAt);
  }
  return listed();
}

/** The page again, after an action on it or a change that came in, where it was: the scroll, and what had the focus */
async function redraw() {
  const y = main.scrollTop;
  const active = document.activeElement;
  const id = active instanceof HTMLElement && main.contains(active) ? active.id : "";
  const range = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? [active.selectionStart, active.selectionEnd] : null;
  await render();
  main.scrollTop = y;
  const again = id ? document.getElementById(id) : null;
  if (again && again !== document.activeElement) {
    again.focus({ preventScroll: true });
    if (range && (again instanceof HTMLInputElement || again instanceof HTMLTextAreaElement)) {
      try {
        again.setSelectionRange(range[0] ?? null, range[1] ?? null);
      } catch {
        // an input without a selection (email, number)
      }
    }
  }
}

const pageFor = (signal: AbortSignal): Page => ({
  main,
  appName: APP_NAME,
  me: state.me!,
  signal,
  workspaces: allWorkspaces,
  redraw,
  setMe: (me) => {
    state.me = me;
    renderSidebar(parseRoute(location.hash));
  },
});

/** The reads of the list: how many set out, and the newest whose answer is the one shown */
const listReads = { asked: 0, applied: 0 };

/**
 * The workspaces this person sees, the categories and their own preferences, again: after a change, and in the
 * background on every page, so a change made elsewhere (another browser, the CLI) shows here too.
 */
async function refreshWorkspaces(signal?: AbortSignal) {
  // Of two reads at once, the one asked for last wins: one that set out before a change ends never undoes what a
  // read made after it brought (a page's read in the background, and the one after an action)
  const mine = ++listReads.asked;
  const [list, categories] = await Promise.all([
    api.workspaces(signal),
    api.categories(signal).catch(() => state.categories),
    refreshPrefs(signal).catch(() => {}),
  ]);
  if (signal?.aborted || mine < listReads.applied) return;
  listReads.applied = mine;
  state.workspaces = list;
  state.categories = categories;
  if (shellReady) renderSidebar(parseRoute(location.hash));
}

/**
 * After a cut, coming back to a hidden tab, or a change in the workspaces this person sees: read the list again, and
 * tell the open page which workspaces have new commits and whether the list itself changed.
 */
async function catchUp(resync = false) {
  if (!state.me) return;
  const before = state.workspaces;
  try {
    await refreshWorkspaces();
    if (state.me.user.isAdmin) await allWorkspaces();
  } catch {
    return; // the next ready tries again
  }
  const old = new Map(before.map((w) => [w.slug, w]));
  const heads = new Set(state.workspaces.filter((w) => old.get(w.slug)?.head !== w.head).map((w) => w.slug));
  const list = before.length !== state.workspaces.length || state.workspaces.some((w) => !old.has(w.slug) || !sameDescription(old.get(w.slug)!, w));
  paintHere();
  // After a cut, nothing is replayed: the people, and the lines of the top folders, may have changed meanwhile
  liveChanged({ workspaces: heads, commits: [], list, people: resync, ...(resync ? { folders: new Set(state.workspaces.map((w) => w.slug)) } : {}) });
}

const liveHooks: LiveHooks = {
  // The list keeps each workspace's last change: a new object, so pages comparing heads see it moved
  commit: (e) => {
    const patch = (w: WorkspaceInfo) => (w.slug === e.workspace ? { ...w, head: e.commit, updatedAt: e.at, updatedBy: e.author.name || e.author.email } : w);
    state.workspaces = state.workspaces.map(patch);
    state.archived = state.archived.map(patch);
  },
  workspaces: () => void catchUp(),
  // After a cut, or seen again: whatever shows people reads them again too, as nothing is replayed
  resync: () => void catchUp(true),
  presence: () => paintHere(),
  // Pinned elsewhere (another browser, fontego pin): the sidebar as the API has it now
  preferences: () =>
    void refreshPrefs()
      .then(() => shellReady && renderSidebar(parseRoute(location.hash)))
      .catch(() => {}),
  // Their own name or photo may be the one that changed: the sidebar shows it
  people: () => {
    liveChanged({ workspaces: new Set(), commits: [], people: true });
    void api
      .me()
      .then((me) => {
        if (!state.me || me.user.id !== state.me.user.id) return;
        state.me = me;
        if (shellReady) renderSidebar(parseRoute(location.hash));
      })
      .catch(() => {});
  },
  signedOut: () => {
    if (state.me) sessionChanged(navigation?.signal ?? new AbortController().signal, "#/login");
  },
};

async function render() {
  // The page that was open stops listening; the one drawn now says what it wants to hear
  setLiveView(null);
  navigation?.abort();
  navigation = new AbortController();
  const { signal } = navigation;
  const route = parseRoute(location.hash);
  setDrawer(false);
  closePopover(false);
  if (route.name === "login") {
    shellReady = false;
    if (route.code) {
      try {
        await api.signIn({ code: route.code });
        return sessionChanged(signal, `#${route.next ?? "/"}`, true);
      } catch (e) {
        if (signal.aborted) return;
        history.replaceState(null, "", "#/login");
        if (e instanceof ApiError && e.code === "other_account") return renderSwitch(route.code, route.next, e.details as OtherAccount, signal);
        return renderLogin(signal, e instanceof ApiError ? e.message : "Can't reach the server.");
      }
    }
    return renderLogin(signal);
  }
  if (route.name === "link" || route.name === "forgot") {
    shellReady = false;
    return route.name === "link" ? renderLink(route.token, signal) : renderForgot(signal);
  }
  if (route.name === "authorize" || route.name === "device") {
    shellReady = false;
    if (!state.me) {
      try {
        const me = await api.me(signal);
        if (signal.aborted) return;
        state.me = me;
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof ApiError && e.status === 401) return renderLogin(signal, undefined, location.hash.replace(/^#/, ""));
        clear(appEl);
        return appEl.appendChild(errorPanel(e));
      }
    }
    return route.name === "authorize" ? renderAuthorize(route.query, signal) : renderDevice(route.code, signal);
  }
  if (!state.me || !state.loaded) {
    try {
      const me = await api.me(signal);
      signal.throwIfAborted();
      const [list, categories, prefs] = await Promise.all([
        api.workspaces(signal),
        api.categories(signal).catch(() => NO_CATEGORIES),
        api.preferences(signal).catch(() => null),
      ]);
      if (signal.aborted) return;
      state.me = me;
      state.workspaces = list;
      state.categories = categories;
      await usePrefs(me.user.id, prefs, list.map((w) => w.slug));
      if (signal.aborted) return;
      state.loaded = true;
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof ApiError && e.status === 401) {
        shellReady = false;
        return renderLogin(signal);
      }
      clear(appEl);
      return appEl.appendChild(errorPanel(e));
    }
  } else if (route.name !== "workspace" || route.slug !== lastWorkspace) {
    // In the background, in case something changed that no event told; moving from one file or tab of a workspace
    // to another doesn't ask, since its page keeps itself up to date (live.ts) and the list would cost a call for
    // every workspace this person sees on every click
    void refreshWorkspaces(signal).catch(() => {});
  }
  lastWorkspace = route.name === "workspace" ? route.slug : null;
  if (!shellReady) {
    shell();
    shellReady = true;
  }
  startLive(state.me!.user.id, liveHooks);
  // A workspace's page says where this tab is; anywhere else, it is in none
  if (route.name !== "workspace") setPlace(null);
  renderSidebar(route);
  try {
    if (route.name === "home") await renderHome(route, signal);
    else if (route.name === "workspace") await renderWorkspace(page, route, signal);
    else {
      closeWorkspace();
      if (route.name === "admin") {
        if (!state.me?.user.isAdmin) {
          document.title = `Admin · ${APP_NAME}`;
          clear(main);
          main.appendChild(notFound("This page is for the server admins of this Fontego."));
        } else await renderAdmin({ main, appName: APP_NAME, me: state.me, signal, redraw }, route.tab);
      } else if (route.name === "activity") await renderActivity(pageFor(signal));
      else if (route.name === "people") await renderPeople(pageFor(signal), route.invite);
      else if (route.name === "person") await renderPerson(pageFor(signal), route.id);
      else await renderAccount(pageFor(signal));
    }
  } catch (e) {
    if (signal.aborted) return;
    clear(main);
    if (route.name === "workspace") setPlace(null);
    if (route.name === "workspace" && e instanceof ApiError && e.status === 404) {
      // Someone else's workspace looks the same as one that doesn't exist
      document.title = `Not found · ${APP_NAME}`;
      main.appendChild(notFound(`There is no workspace “${route.slug}”, or you are not one of its members.`, "If someone sent you this link, ask an admin of that workspace to add you. "));
    } else main.appendChild(errorPanel(e));
  }
}

window.addEventListener("hashchange", () => void render());
void render();
