// One workspace: its header, then two columns that don't step on each other. On the left the files (explorer.ts), on
// the right its tabs (panels.ts). Moving between files redraws only the left; changing tab, only the right.

import type { CategoriesResponse, CommitEvent, FolderInfo, Member, Me, PathRule, WorkspaceInfo } from "../../../core/src/types.ts";
import { api } from "../api.ts";
import { connectPopover } from "../connect.ts";
import { clear, h, icon, workspaceIcon } from "../dom.ts";
import { hereMark } from "../here.ts";
import { setLiveView, setPlace, type LiveChange } from "../live.ts";
import { pinned, setPin } from "../prefs.ts";
import { hrefs, parseRoute, workspaceHref, type Route, type WorkspaceLocation, type WorkspaceTab } from "../routes.ts";
import { basename, button, dateText, dirname, firstName, messageOf, noticeOf, plural, roleSpan, sameDescription, setNotice, takeNotice, updatedLine, type Notice } from "../ui.ts";
import { changedPaths } from "./extension.ts";
import { explorer, type Explorer, type FileNews } from "./explorer.ts";
import { tagsInUse } from "./icon-tags.ts";
import { refreshConversations } from "./conversations.ts";
import { panel, refreshPanel, TAB_LABELS, type PanelData } from "./panels.ts";
import { pathRules, type PathRules } from "./rules.ts";
import type { WorkspaceTree } from "./tree.ts";
import { editingIn, type WorkspaceContext } from "./views.ts";

export interface PageHost {
  main: HTMLElement;
  appName: string;
  me: () => Me;
  workspaces: () => WorkspaceInfo[];
  /** A workspace this person sees, archived ones too for a server admin */
  find: (slug: string) => WorkspaceInfo | undefined;
  /** The instance's list of categories, or the ones in use */
  categories: () => CategoriesResponse;
  navigate: (href: string) => void;
  /** Draws the page at the current address again */
  render: () => Promise<void>;
  refreshWorkspaces: () => Promise<void>;
  /** The list read again, and the open page and the sidebar told what changed in it, as after a live event */
  catchUp: () => Promise<void>;
  renderSidebar: () => void;
  errorPanel: (e: unknown) => HTMLElement;
  getTree: (slug: string, head: string | null, signal: AbortSignal) => Promise<WorkspaceTree>;
  dropTree: (slug: string) => void;
}

type WorkspaceRoute = Extract<Route, { name: "workspace" }>;

interface Frame {
  w: WorkspaceInfo;
  tree: WorkspaceTree;
  rules: PathRules;
  data: PanelData;
  root: HTMLElement;
  notice: HTMLElement;
  explorer: Explorer;
  tabs: HTMLElement;
  panel: HTMLElement;
  /** What each column shows now, so a navigation redraws only the one that changes */
  left: string | null;
  right: string | null;
  /** Each column's drawing in progress: only a newer one for the same column stops it, not a change in the other */
  leftDraw: AbortController | null;
  rightDraw: AbortController | null;
  ctx: WorkspaceContext | null;
  /** What someone else's change meant for the file open on the left, at the top */
  liveNotice: HTMLElement;
}

let frame: Frame | null = null;
/** After an action that didn't change anything: draw both columns again anyway, where they were */
let force = false;
let keepScroll: number | null = null;

/** Leaving the workspace pages: the next one is built from scratch */
export function closeWorkspace() {
  frame?.leftDraw?.abort();
  frame?.rightDraw?.abort();
  frame?.explorer.close();
  frame = null;
}

/** The files of the open workspace, for Jump to */
export const openFiles = (): { w: WorkspaceInfo; paths: string[]; href: (p: string) => string } | null =>
  frame?.ctx ? { w: frame.w, paths: frame.tree.files.map((f) => f.path), href: (p) => frame!.ctx!.href({ path: p, search: null }) } : null;

/** Up one folder from what is open (Backspace), or null at the top */
export function upHref(): string | null {
  const c = frame?.ctx;
  if (!c || c.loc.search !== null || !c.loc.path) return null;
  return c.href({ path: dirname(c.loc.path) || null, search: null });
}

export const focusFiles = () => frame?.explorer.focusFilter();

function header(host: PageHost, w: WorkspaceInfo, members: Member[], notice: HTMLElement): HTMLElement {
  const isPinned = () => pinned().includes(w.slug);
  const pinLabel = h("span", {}, isPinned() ? "Pinned" : "Pin");
  const pin = h("button", { class: "tool pressable", type: "button", "aria-pressed": String(isPinned()) }, icon("star"), pinLabel);
  const show = () => {
    pin.setAttribute("aria-pressed", String(isPinned()));
    pinLabel.textContent = isPinned() ? "Pinned" : "Pin";
    host.renderSidebar();
  };
  // At once, here and in the sidebar; if the API says no, back as it was, and the notice at the top says why.
  pin.addEventListener("click", () => {
    const on = !isPinned();
    const done = setPin(w.slug, on);
    show();
    done.catch((e: unknown) => {
      show();
      notice.replaceChildren(noticeOf({ ok: false, content: `Couldn't ${on ? "pin" : "unpin"} ${w.name}: ${messageOf(e)}` }));
    });
  });
  const connect = h(
    "button",
    { class: "small-button primary-small pressable", type: "button", id: "connect-btn", "aria-haspopup": "dialog", "aria-expanded": "false" },
    icon("terminal"),
    h("span", {}, "Use on your computer"),
  );
  connect.addEventListener("click", () => connectPopover(w, connect));
  return h(
    "header",
    { class: "ws-head" },
    h(
      "nav",
      { class: "crumbs", "aria-label": "Breadcrumb" },
      h("a", { href: hrefs.home() }, "Workspaces"),
      w.archivedAt
        ? [h("span", { class: "sep" }, "/"), h("a", { href: hrefs.archived() }, "Archived")]
        : w.category
          ? [h("span", { class: "sep" }, "/"), h("a", { href: hrefs.category(w.category) }, w.category)]
          : null,
    ),
    h(
      "div",
      { class: "ws-title-row" },
      h(
        "div",
        { class: "ws-title" },
        w.icon ? workspaceIcon(w.icon, "ws-icon head-icon") : null,
        h("h1", {}, h("a", { href: hrefs.workspace(w.slug) }, w.name)),
        roleSpan(w.role),
        w.archivedAt ? h("span", { class: "badge archived" }, "Archived") : null,
      ),
      h("div", { class: "tools ws-tools" }, pin, connect),
    ),
    w.description ? h("p", { class: "ws-desc" }, w.description) : h("p", { class: "ws-desc muted" }, "No description yet."),
    h(
      "div",
      { class: "ws-meta" },
      updatedLine(w, "No changes yet", "muted"),
      members.length
        ? h(
            "p",
            { class: "members muted" },
            `${plural(members.length, "member")}: `,
            members.map((m, i) => [i ? ", " : "", m.name || m.email, h("span", { class: "muted" }, ` (${m.role})`)]),
          )
        : null,
      hereMark("head", w.slug),
    ),
  );
}

function archivedNotice(host: PageHost, w: WorkspaceInfo, done: WorkspaceContext["done"]): HTMLElement {
  return h(
    "div",
    { class: "notice", role: "note" },
    h(
      "p",
      {},
      h("strong", {}, "Archived. "),
      `It was archived on ${dateText(w.archivedAt!)}: it's out of everyone's lists, and read-only until a server admin brings it back. Synced folders keep their copy.`,
    ),
    host.me().user.isAdmin
      ? h(
          "div",
          { class: "actions" },
          button("Unarchive", async (b) => {
            b.disabled = true;
            try {
              await api.admin.unarchive(w.slug);
              done({ ok: true, content: `${w.name} is back, as it was.` }, { changed: true });
            } catch (e) {
              done({ ok: false, content: messageOf(e) });
            }
          }),
        )
      : null,
  );
}

async function build(host: PageHost, w: WorkspaceInfo, signal: AbortSignal): Promise<Frame> {
  const [tree, rules, members, folders] = await Promise.all([
    host.getTree(w.slug, w.head, signal),
    api.paths(w.slug, signal).catch((): PathRule[] => []),
    api.members(w.slug, signal).catch((): Member[] => []),
    api.folders(w.slug, signal).catch((): FolderInfo[] => []),
  ]);
  signal.throwIfAborted();
  const f: Frame = {
    w,
    tree,
    rules: pathRules(rules),
    data: { members, categories: host.categories(), folders, tagsInUse: tagsInUse(host.workspaces()) },
    root: h("div", {}),
    notice: h("div", {}),
    explorer: null as unknown as Explorer,
    tabs: h("nav", { class: "tabs", "aria-label": "Workspace" }),
    panel: h("div", { class: "ws-panel" }),
    left: null,
    right: null,
    leftDraw: null,
    rightDraw: null,
    ctx: null,
    liveNotice: h("div", {}),
  };
  const first = context(host, f, { slug: w.slug, path: null, search: null, tab: "about", only: false });
  const split = h("div", { class: "ws-split" });
  // A view of an extension takes the whole width: the tabs on the right hide while it shows
  f.explorer = explorer(first, host.navigate, host.errorPanel, (on) => split.classList.toggle("is-wide", on));
  split.append(f.explorer.el, h("aside", { class: "ws-right", "aria-label": "About this workspace" }, f.tabs, f.panel));
  f.root.append(header(host, w, members, f.notice), f.liveNotice, f.notice, w.archivedAt ? archivedNotice(host, w, first.done) : "", split);
  return f;
}

function context(host: PageHost, f: Frame, loc: WorkspaceLocation): WorkspaceContext {
  const c: WorkspaceContext = {
    w: f.w,
    tree: f.tree,
    rules: f.rules,
    folderNotes: new Map(f.data.folders.filter((x) => x.exists && x.description).map((x) => [x.path, x.description!])),
    loc,
    serverAdmin: host.me().user.isAdmin,
    meEmail: host.me().user.email,
    meId: host.me().user.id,
    href: (o) => {
      const path = "path" in o ? (o.path ?? null) : loc.path;
      const search = "search" in o ? (o.search ?? null) : "path" in o ? null : loc.search;
      const tab = o.tab ?? loc.tab;
      const only = "only" in o ? !!o.only : path === loc.path ? loc.only : false;
      // The conversation open in its tab stays while the files change; another tab, or naming none, leaves it
      const conversation = "conversation" in o ? (o.conversation ?? null) : tab === loc.tab ? (loc.conversation ?? null) : null;
      return workspaceHref({ slug: loc.slug, path, search, tab, only, conversation });
    },
    done: (notice: Notice, o = {}) => void finish(host, f, notice, o),
    redraw: () => void f.explorer.update(c, new AbortController().signal).catch(() => {}),
  };
  return c;
}

async function finish(host: PageHost, f: Frame, notice: Notice, o: { changed?: boolean; go?: string }) {
  // The person went to another page while the action ran: that page stays open. What the change touched comes up to
  // date in it as any change does (the list, the sidebar), and a failure waits for the next page drawn, never lost.
  const now = parseRoute(location.hash);
  if (now.name !== "workspace" || now.slug !== f.w.slug) {
    if (!notice.ok) setNotice(notice);
    if (o.changed) {
      host.dropTree(f.w.slug);
      await host.catchUp();
    }
    return;
  }
  setNotice(notice);
  keepScroll = host.main.scrollTop;
  if (o.changed) {
    if (frame === f) closeWorkspace();
    host.dropTree(f.w.slug);
    await host.refreshWorkspaces().catch(() => {});
  } else force = true;
  if (o.go && o.go !== location.hash) {
    keepScroll = null;
    return host.navigate(o.go);
  }
  await host.render();
}

async function drawRight(host: PageHost, f: Frame, c: WorkspaceContext) {
  f.rightDraw?.abort();
  const mine = new AbortController();
  f.rightDraw = mine;
  const signal = mine.signal;
  const redraw = () => void drawRight(host, f, c);
  f.panel.className = `ws-panel tab-${c.loc.tab}`;
  try {
    const view = await panel(c, f.data, signal, host.navigate, redraw);
    if (signal.aborted) return;
    clear(f.panel);
    f.panel.append(...view);
  } catch (e) {
    if (signal.aborted) return;
    clear(f.panel);
    f.panel.appendChild(host.errorPanel(e));
  }
}

export async function renderWorkspace(host: PageHost, route: WorkspaceRoute, signal: AbortSignal) {
  const listed = host.workspaces().find((x) => x.slug === route.slug);
  // Archived ones are in nobody's list; a server admin still opens them
  const w = listed ?? (await api.workspace(route.slug, signal));
  signal.throwIfAborted();
  let f = frame;
  if (!f || f.w.slug !== w.slug || f.w.head !== w.head || f.w.archivedAt !== w.archivedAt || f.w.name !== w.name || !host.main.contains(f.root)) {
    f = await build(host, w, signal);
    if (signal.aborted) return;
    closeWorkspace();
    frame = f;
    clear(host.main);
    host.main.appendChild(f.root);
  }
  const manage = w.role === "admin";
  // Settings is for its admins
  const hidden = (t: WorkspaceTab) => t === "settings" && !manage;
  const tab: WorkspaceTab = hidden(route.tab) ? "about" : route.tab;
  const loc: WorkspaceLocation = { slug: w.slug, path: route.path, search: route.search, tab, only: route.only, conversation: route.conversation ?? null };
  const c = context(host, f, loc);
  f.ctx = c;
  // The others see this tab here (nobody is in an archived workspace), and its changes come in by themselves.
  setPlace(w.archivedAt ? null : w.slug, editingIn(w.slug));
  setLiveView((change) => void liveRefresh(host, change));
  document.title = `${loc.path && loc.search === null ? basename(loc.path) : w.name} · ${host.appName}`;
  clear(f.notice);
  const n = takeNotice();
  if (n) f.notice.appendChild(n);

  clear(f.tabs);
  for (const [k, label, ic] of TAB_LABELS) {
    if (hidden(k)) continue;
    f.tabs.appendChild(
      h(
        "a",
        { class: "tab pressable", href: c.href({ tab: k }), "aria-current": k === tab ? "page" : null },
        icon(ic),
        label,
        k === "access" ? h("span", { class: "tab-count" }, String(f.data.members.length)) : null,
      ),
    );
  }

  const left = `${loc.path}|${loc.search}`;
  const right = `${loc.tab}|${loc.only ? loc.path : ""}|${loc.conversation ?? ""}`;
  const redo = force;
  force = false;
  const jobs: Array<Promise<void>> = [];
  if (left !== f.left || redo) {
    if (left !== f.left && keepScroll === null) host.main.scrollTop = 0;
    // What someone else's change meant for the file that was open
    if (left !== f.left) clear(f.liveNotice);
    f.left = left;
    f.leftDraw?.abort();
    f.leftDraw = new AbortController();
    jobs.push(f.explorer.update(c, f.leftDraw.signal));
  }
  if (right !== f.right || redo) {
    f.right = right;
    jobs.push(drawRight(host, f, c));
  }
  await Promise.all(jobs);
  if (signal.aborted) return;
  if (keepScroll !== null) {
    host.main.scrollTop = keepScroll;
    keepScroll = null;
  }
  // A change came in while the page was being drawn (it shows the head it started from, whole): it comes in now
  const listedNow = host.workspaces().find((x) => x.slug === f.w.slug);
  if (listedNow && listedNow.head !== f.w.head) void liveRefresh(host, { workspaces: new Set([f.w.slug]), commits: [] });
}

/** Who made the last of these commits that touched a path, for a person: "Ana", "Ana's agent"; or "Someone" */
function whoTouched(commits: CommitEvent[], slug: string, path: string): string {
  const e = [...commits].reverse().find((x) => x.workspace === slug && x.changes.some((ch) => ch.path === path));
  if (!e) return "Someone";
  const name = e.author.name || e.author.email;
  return e.agent ? `${firstName(name)}'s agent` : name;
}

/** At the top: what someone else's change meant for the file open on the left. Never touches the editor. */
function fileNotice(f: Frame, news: FileNews, commits: CommitEvent[]) {
  const who = whoTouched(commits, f.w.slug, news.path);
  const name = basename(news.path);
  const folder = f.ctx?.href({ path: dirname(news.path) || null, search: null, only: false }) ?? hrefs.workspace(f.w.slug);
  const text = news.editing
    ? news.gone
      ? `${who} deleted ${name} while you were editing it. Your text is still here: copy it if you want to keep it.`
      : `${who} changed ${name} while you were editing it. Save to put your text together with theirs; if you both changed the same lines, nothing is saved and you see where.`
    : `${who} deleted ${name} just now.`;
  clear(f.liveNotice);
  f.liveNotice.appendChild(
    h(
      "div",
      { class: "notice", role: "status" },
      h("p", {}, text),
      news.gone && !news.editing ? h("div", { class: "actions" }, h("a", { class: "small-button pressable", href: folder }, "Back to the folder")) : null,
    ),
  );
}

/** The names of a tree's top folders, as one text to compare */
const topFolders = (t: WorkspaceTree) =>
  t.root.children
    .filter((n) => n.type === "folder")
    .map((n) => n.name)
    .join("/");

/**
 * The lines of the top folders, read again after one was set or taken away (by someone else, or with the CLI): the
 * grid's tiles take them where they are. Settings keeps what it shows until it is drawn again, as with every change
 * that comes in, so nothing typed there is lost.
 */
async function refreshFolders(host: PageHost, f: Frame) {
  const work = new AbortController();
  const stop = () => work.abort();
  window.addEventListener("hashchange", stop, { once: true });
  try {
    const folders = await api.folders(f.w.slug, work.signal);
    if (frame !== f || !f.ctx || work.signal.aborted || !host.main.contains(f.root)) return;
    f.data.folders = folders;
    const c = context(host, f, f.ctx.loc);
    f.ctx = c;
    const y = host.main.scrollTop;
    await f.explorer.refresh(c, work.signal);
    if (frame === f) host.main.scrollTop = y;
  } catch (e) {
    if (!work.signal.aborted) console.warn("folder lines:", e);
  } finally {
    window.removeEventListener("hashchange", stop);
  }
}

/**
 * Someone changed workspaces: if the open one is among them, it comes up to date where it is. The new files go into
 * the column on the left, which draws again what it shows (the scroll stays, the editor is never touched), and the
 * tab on the right takes what is new.
 */
async function liveRefresh(host: PageHost, change: LiveChange) {
  const f = frame;
  if (!f?.ctx || !host.main.contains(f.root)) return;
  const w = host.workspaces().find((x) => x.slug === f.w.slug);
  // The workspace itself changed for this person (renamed, another role, archived or brought back, or they were taken
  // out): the page again, unless they are in the middle of an edit, which stays (saving says what happened).
  if (change.list && !editingIn(f.w.slug)) {
    const now = host.find(f.w.slug);
    // An archived workspace is in nobody's list but a server admin's: not finding it says nothing new
    const same = now ? sameDescription(now, f.w) : !!f.w.archivedAt;
    if (!same) return host.render();
  }
  // Its history was rewritten (paths taken out of every commit, or put back): every commit it shows has another id now,
  // so the page again, unless someone is in the middle of an edit (saving it then merges as any other)
  if (change.history?.has(f.w.slug) && !editingIn(f.w.slug)) return host.render();
  // A conversation here changed; or people did, or the connection came back (people: true), and names or what was
  // missed may have: the Conversations tab, if it shows, takes it where it is
  if (change.conversations?.has(f.w.slug) || change.people) void refreshConversations(f.ctx);
  // A line of a top folder changed: the tiles take it where they are
  if (change.folders?.has(f.w.slug)) void refreshFolders(host, f);
  if (!change.workspaces.has(f.w.slug) || !w || w.head === f.w.head) return;
  const work = new AbortController();
  // A navigation meanwhile draws the page anew: this stops
  const stop = () => work.abort();
  window.addEventListener("hashchange", stop, { once: true });
  try {
    const tree = await host.getTree(w.slug, w.head, work.signal);
    // A newer change came in meanwhile: its own refresh draws it, never this older one after it
    if (frame !== f || work.signal.aborted || host.workspaces().find((x) => x.slug === w.slug)?.head !== w.head) return;
    // A top folder came or went: its line comes back or goes with it
    if (topFolders(tree) !== topFolders(f.tree)) {
      const folders = await api.folders(w.slug, work.signal).catch(() => null);
      if (frame !== f || work.signal.aborted) return;
      if (folders) f.data.folders = folders;
    }
    const before = f.w.head;
    f.w = w;
    f.tree = tree;
    const c = context(host, f, f.ctx.loc);
    f.ctx = c;
    const y = host.main.scrollTop;
    const news = await f.explorer.refresh(c, work.signal);
    // A view of an extension reads what changed (all of it, when a commit in between didn't come)
    f.explorer.changed(w.head, changedPaths(change.commits, w.slug, before, w.head));
    if (news) fileNotice(f, news, change.commits);
    if (await refreshPanel(c)) await drawRight(host, f, c);
    if (frame === f) host.main.scrollTop = y;
  } catch (e) {
    if (!work.signal.aborted) console.warn("live refresh:", e);
  } finally {
    window.removeEventListener("hashchange", stop);
  }
}
