// Changes, newest first and by day, with the filters above them: the Activity page (every workspace someone reads),
// a workspace's Activity tab, a file's history and a person's recent changes. One change is one commit as the API
// gives it (GET /activity and /history answer the same shape), with who made it resolved by the server.
//
// `changeRow` draws one, and `feed` a list that asks the API for a page at a time with its filters; both are meant to
// be reused (the live updates mark new ones with `fresh`).

import type { Commit, CommitFile, WorkspaceInfo } from "../../core/src/types.ts";
import { clear, h, icon, relativeTime } from "./dom.ts";
import { workspaceHref } from "./routes.ts";
import { avatar, button, cliLine, dayLabel, messageOf, section, whoOf, type MadeBy } from "./ui.ts";

const VIA: Record<string, string> = { fontego: "CLI", web: "Web", api: "API", mcp: "MCP" };
export const firstLine = (m: string) => m.split("\n")[0] || "(no message)";

/** The person, or their agent with its mark and its name in the tooltip */
export function agentMark(c: MadeBy): HTMLElement | string {
  if (!c.by?.agent) return whoOf(c);
  return h("span", { class: "agent-mark", title: `${whoOf(c)}, ${c.by.agent}` }, icon("agent"), whoOf(c));
}

const REJECTED_TITLE = "Files like this run commands on members’ computers, so they are not synced";
const SHOWN_FILES = 3;

/** How a file of a change is marked, as GitHub's lists do; the CLI says the same with A, M and D */
const FILE_MARK: Record<CommitFile["status"], { mark: string; label: string }> = {
  added: { mark: "+", label: "added" },
  modified: { mark: "•", label: "changed" },
  deleted: { mark: "−", label: "deleted" },
};

/** Under a change, its files: the first three, and the rest on asking; a link while the file is still there */
function fileList(c: Commit, href: (path: string) => string | null): HTMLElement {
  const files = c.files ?? [];
  const ul = h("ul", { class: "commit-files" });
  const item = (f: CommitFile) => {
    const deleted = f.status === "deleted";
    const link = deleted ? null : href(f.path);
    const { mark, label } = FILE_MARK[f.status] ?? FILE_MARK.modified;
    return h(
      "li",
      {},
      h("span", { class: "op", "aria-label": label, title: label }, mark),
      deleted ? h("del", {}, f.path) : link ? h("a", { href: link, title: f.path }, f.path) : h("span", { class: "p", title: f.path }, f.path),
    );
  };
  const draw = (all: boolean) => {
    clear(ul);
    ul.append(...files.slice(0, all ? files.length : SHOWN_FILES).map(item));
    const hidden = all ? 0 : files.length - SHOWN_FILES;
    if (hidden > 0) ul.appendChild(h("li", {}, h("button", { class: "more-files", type: "button", onclick: () => draw(true) }, `+ ${hidden} more files`)));
    // The API sends the first ones of a big change: the rest are counted, never made up
    const total = c.filesTotal ?? files.length;
    if (all && total > files.length) ul.appendChild(h("li", {}, h("span", { class: "p muted" }, `and ${total - files.length} more`)));
  };
  draw(false);
  return ul;
}

export interface ChangeRowOptions {
  /** When the list mixes workspaces: the one it is in */
  workspace?: WorkspaceInfo | null;
  /** Where a file of this change opens, or null when it isn't there any more */
  fileHref?: (path: string) => string | null;
  /** Came in while the page was open */
  fresh?: boolean;
}

/** One change: its message and marks, who made it, where, when, how, and its files when they came. */
export function changeRow(c: Commit, o: ChangeRowOptions = {}): HTMLElement {
  const client = c.by?.client;
  const via = client ? (VIA[client] ?? client) : null;
  const rejected = c.files?.some((f) => f.rejected);
  const w = o.workspace;
  return h(
    "li",
    { class: o.fresh ? "fresh" : null },
    h(
      "div",
      { class: "with-avatar" },
      // An agent's change keeps its mark beside it, never its person's photo
      avatar(c.by?.agent ? null : c.by?.user),
      h(
        "div",
        {},
        h(
          "div",
          { class: "commit-msg" },
          firstLine(c.message),
          o.fresh ? h("span", { class: "badge new" }, "New") : null,
          rejected ? h("span", { class: "badge rejected", title: REJECTED_TITLE }, "Rejected path") : null,
        ),
        h(
          "div",
          { class: "commit-meta muted" },
          agentMark(c),
          c.by?.agent ? ` (${c.by.agent})` : "",
          w ? [" in ", h("a", { href: workspaceHref({ slug: w.slug, path: null, search: null, tab: "activity", only: false }) }, w.name)] : null,
          " · ",
          h("time", { datetime: c.date, title: new Date(c.date).toLocaleString() }, relativeTime(c.date)),
          via ? ` · ${via}` : "",
          " · ",
          h("code", {}, c.commit.slice(0, 7)),
        ),
        c.files?.length ? fileList(c, o.fileHref ?? (() => null)) : null,
      ),
    ),
  );
}

/** A file's place in its workspace, for the links under a change */
export const fileHrefIn = (slug: string) => (path: string) => workspaceHref({ slug, path, search: null, tab: "activity", only: false });

export interface FeedFilter {
  kind: "all" | "people" | "agents";
  /** An account's id, or "" for anyone */
  who: string;
  /** A workspace's id, when the list mixes several */
  ws: string;
}

/** A page of changes, and the cursor of the next (older) one */
export interface FeedPage {
  commits: Commit[];
  next: string | null;
  /** Workspaces the server is still reading: their changes may be missing for now */
  indexing?: string[];
}

export interface FeedOptions {
  /** One page with these filters, after `cursor` (null: the newest) */
  load: (f: FeedFilter, cursor: string | null, signal: AbortSignal) => Promise<FeedPage>;
  /** Who the Person filter offers: [account id, name] */
  people: Array<[string, string]>;
  /** With several workspaces: they are a filter, and each change says which it is in */
  workspaces?: WorkspaceInfo[];
  /** Where a file of a change opens, or null */
  fileHref: (c: Commit, path: string) => string | null;
  empty: string;
  /** Aborted when the person leaves the page */
  signal: AbortSignal;
  /** The same list from a terminal, with the filters chosen; it shows under them */
  command?: (f: FeedFilter) => string;
  /** false: no filters, for a list the CLI can't filter the same way (one file's history) */
  filters?: boolean;
}

/** Changes that didn't come: why, in place of the list */
const failed = (e: unknown) => h("div", { class: "panel error", role: "alert" }, h("strong", {}, "The changes didn’t load"), h("p", {}, messageOf(e)));

/** A list of changes on a page, and how to bring it up to date */
export interface FeedList {
  /** The filters and, under them, the same list as a command */
  form: HTMLElement;
  list: HTMLElement;
  /**
   * Changes came in: asks again for the newest page, with the filters as they are, and puts on top, marked New, the
   * changes that weren't there. Older pages already shown stay. Calls wait for the one before.
   */
  refresh: () => Promise<void>;
}

/**
 * The filters, and the list under them that follows them: each filter asks the API again, "Show older changes" adds
 * the next page under what is there, and `refresh` brings in what came meanwhile.
 */
export async function feed(f: FeedFilter, o: FeedOptions): Promise<FeedList> {
  if (f.who && !o.people.some(([id]) => id === f.who)) f.who = "";
  if (f.ws && !o.workspaces?.some((w) => w.slug === f.ws)) f.ws = "";
  const bySlug = new Map((o.workspaces ?? []).map((w) => [w.slug, w]));
  const list = h("div", { "aria-live": "polite" });
  /** What the list shows now: every page loaded, newest first */
  let items: Commit[] = [];
  let next: string | null = null;
  let indexing: string[] = [];
  /** The changes that came in while the page was open */
  const fresh = new Set<string>();
  /** The list for the filters chosen now: a new choice, or leaving the page, stops whatever it was loading */
  let current = new AbortController();
  o.signal.addEventListener("abort", () => current.abort(), { once: true });

  const filtered = () => f.kind !== "all" || !!f.who || !!f.ws;
  const emptyPanel = () =>
    h("div", { class: "panel" }, h("strong", {}, filtered() ? "No changes match" : "No changes yet"), h("p", { class: "muted" }, filtered() ? "Change the filters to see more." : o.empty));
  const indexingNote = (slugs: string[]) =>
    h(
      "div",
      { class: "notice", role: "note" },
      h("p", {}, `Fontego is still reading the history of ${slugs.map((s) => bySlug.get(s)?.name ?? s).join(", ")}: some of its changes may be missing for now.`),
    );

  const more = h("p", { class: "more-changes" });
  more.appendChild(
    button("Show older changes", async (b) => {
      const signal = current.signal;
      b.disabled = true;
      try {
        const page = await o.load(f, next, signal);
        if (signal.aborted) return;
        const known = new Set(items.map((c) => c.commit));
        items = [...items, ...page.commits.filter((c) => !known.has(c.commit))];
        next = page.next;
        draw();
      } catch (e) {
        if (!signal.aborted) more.replaceWith(failed(e));
      } finally {
        b.disabled = false;
      }
    }),
  );

  /** The list as it is now, by day */
  function draw() {
    clear(list);
    if (indexing.length) list.appendChild(indexingNote(indexing));
    if (!items.length) return void list.appendChild(emptyPanel());
    let day = "";
    let ul: HTMLElement | null = null;
    for (const c of items) {
      const d = dayLabel(c.date);
      if (d !== day || !ul) {
        day = d;
        ul = h("ul", { class: "commits" });
        list.append(h("h3", { class: "day" }, d), ul);
      }
      ul.appendChild(changeRow(c, { workspace: o.workspaces ? bySlug.get(c.workspace ?? "") : null, fileHref: (p) => o.fileHref(c, p), fresh: fresh.has(c.commit) }));
    }
    if (next) list.appendChild(more);
  }

  /** The newest page for the filters chosen now, from scratch */
  const load = async () => {
    current.abort();
    current = new AbortController();
    const signal = current.signal;
    if (o.signal.aborted) return current.abort();
    try {
      const page = await o.load(f, null, signal);
      if (signal.aborted) return;
      items = page.commits;
      next = page.next;
      indexing = page.indexing ?? [];
      fresh.clear();
      draw();
    } catch (e) {
      if (signal.aborted) return;
      clear(list);
      list.appendChild(failed(e));
    }
  };

  let refreshing = Promise.resolve();
  const refresh = () =>
    (refreshing = refreshing.then(async () => {
      const signal = current.signal;
      const page = await o.load(f, null, signal).catch(() => null);
      if (!page || signal.aborted) return;
      const known = new Set(items.map((c) => c.commit));
      const added = page.commits.filter((c) => !known.has(c.commit));
      for (const c of added) fresh.add(c.commit);
      if (!items.length || (added.length === page.commits.length && page.next)) {
        // Nothing was shown, or more came than a page holds and what is shown no longer joins it: from the newest
        items = page.commits;
        next = page.next;
      } else {
        // Newest first, as the API orders them; what was already shown keeps its order among the rest
        items = [...added, ...items].sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
      }
      indexing = page.indexing ?? [];
      draw();
    }));

  const terminal = h("div", {});
  const showCommand = () => {
    clear(terminal);
    if (o.command) terminal.appendChild(cliLine(o.command(f)));
  };
  const select = (id: string, label: string, value: string, options: Array<[string, string]>, set: (v: string) => void) => {
    const s = h("select", { id }, options.map(([v, t]) => h("option", { value: v, selected: v === value }, t)));
    s.addEventListener("change", () => {
      set(s.value);
      showCommand();
      void load();
    });
    return h("label", { for: id }, label, s);
  };
  // A list that can't be filtered the same way from a terminal (one file's history) has no filters
  const form =
    o.filters === false
      ? null
      : h(
          "form",
          { class: "inline-form activity-filters" },
          select("f-kind", "Made by", f.kind, [["all", "People and agents"], ["people", "People"], ["agents", "Agents"]], (v) => (f.kind = v as FeedFilter["kind"])),
          select("f-who", "Person", f.who, [["", "Anyone"], ...o.people], (v) => (f.who = v)),
          o.workspaces ? select("f-ws", "Workspace", f.ws, [["", "All workspaces"], ...o.workspaces.map((w): [string, string] => [w.slug, w.name])], (v) => (f.ws = v)) : null,
        );
  form?.addEventListener("submit", (e) => e.preventDefault());
  showCommand();
  await load();
  return { form: h("div", {}, form, terminal), list, refresh };
}

/** Changes as the API asks for them: the filters as its query */
export const activityQuery = (f: FeedFilter, cursor: string | null) => ({
  ...(f.kind !== "all" ? { kind: f.kind } : {}),
  ...(f.who ? { person: f.who } : {}),
  ...(f.ws ? { workspace: f.ws } : {}),
  ...(cursor ? { cursor } : {}),
});

/**
 * The newest few changes in a section (a person's recent changes), that bring themselves up to date: `refresh` reads
 * them again and marks New the ones that weren't there. Nothing at all while there are none.
 */
export function newestChanges(
  title: string,
  first: Commit[],
  o: { load: (signal: AbortSignal) => Promise<Commit[]>; workspaces?: WorkspaceInfo[]; signal: AbortSignal },
): { el: HTMLElement; refresh: () => Promise<void> } {
  const bySlug = new Map((o.workspaces ?? []).map((w) => [w.slug, w]));
  const el = h("div", {});
  const fresh = new Set<string>();
  let shown = first;
  const draw = () => {
    clear(el);
    if (!shown.length) return;
    el.appendChild(
      section(
        title,
        h(
          "ul",
          { class: "commits" },
          shown.map((c) => changeRow(c, { workspace: bySlug.get(c.workspace ?? "") ?? null, fileHref: c.workspace ? fileHrefIn(c.workspace) : undefined, fresh: fresh.has(c.commit) })),
        ),
      ),
    );
  };
  let refreshing = Promise.resolve();
  const refresh = () =>
    (refreshing = refreshing.then(async () => {
      const now = await o.load(o.signal).catch(() => null);
      if (!now || o.signal.aborted) return;
      const known = new Set(shown.map((c) => c.commit));
      for (const c of now) if (!known.has(c.commit)) fresh.add(c.commit);
      shown = now;
      draw();
    }));
  draw();
  return { el, refresh };
}
