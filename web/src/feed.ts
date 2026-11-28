// Changes, newest first and by day, with the filters above them: a workspace's Activity tab, the Activity page with
// every workspace someone sees, and a person's recent changes.

import type { Commit, WorkspaceInfo } from "../../core/src/types.ts";
import { api } from "./api.ts";
import { clear, h, relativeTime } from "./dom.ts";
import { workspaceHref } from "./routes.ts";
import { avatar, dayLabel } from "./ui.ts";
import { agentMark } from "./workspace/views.ts";

const VIA: Record<string, string> = { fontego: "CLI", web: "Web", api: "API", mcp: "MCP" };
const firstLine = (m: string) => m.split("\n")[0] || "(no message)";

/** A commit, and the workspace it is in when the list mixes several */
export interface FeedEvent {
  x: Commit;
  w?: WorkspaceInfo;
}

export function eventRow({ x, w }: FeedEvent): HTMLElement {
  const via = x.trailers.Client ? VIA[x.trailers.Client] ?? x.trailers.Client : null;
  return h(
    "li",
    {},
    h(
      "div",
      { class: "with-avatar" },
      avatar(),
      h(
        "div",
        {},
        h("div", { class: "commit-msg" }, firstLine(x.message)),
        h(
          "div",
          { class: "commit-meta muted" },
          agentMark(x),
          x.trailers.Agent ? ` (${x.trailers.Agent})` : "",
          w ? [" in ", h("a", { href: workspaceHref({ slug: w.slug, path: null, search: null, tab: "activity", only: false }) }, w.name)] : null,
          " · ",
          h("time", { datetime: x.date, title: new Date(x.date).toLocaleString() }, relativeTime(x.date)),
          via ? ` · ${via}` : "",
          " · ",
          h("code", {}, x.commit.slice(0, 7)),
        ),
      ),
    ),
  );
}

export const eventList = (events: FeedEvent[]) => h("ul", { class: "commits" }, events.map(eventRow));

/**
 * One call per workspace, side by side. One that fails (gone meanwhile) leaves the others; if they all fail, it is the
 * server or the network, and that is the answer.
 */
export async function eachOf<T>(workspaces: WorkspaceInfo[], read: (w: WorkspaceInfo) => Promise<T[]>, signal?: AbortSignal): Promise<Array<{ w: WorkspaceInfo; out: T[] }>> {
  const results = await Promise.allSettled(workspaces.map((w) => read(w)));
  signal?.throwIfAborted();
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed && results.every((r) => r.status === "rejected")) throw failed.reason;
  return results.map((r, i) => ({ w: workspaces[i]!, out: r.status === "fulfilled" ? r.value : [] }));
}

/**
 * The newest changes of several workspaces, together. Each workspace gives its last `limit`; a workspace that gave
 * that many may have older ones, so the list stops at the oldest change it can vouch for: nothing is missing between
 * the first and the last. `more` says there is something older.
 */
export async function changesIn(workspaces: WorkspaceInfo[], limit: number, signal: AbortSignal): Promise<{ events: FeedEvent[]; more: boolean }> {
  const each = await eachOf(workspaces, (w) => api.history(w.slug, null, signal, limit), signal);
  let from = -Infinity;
  for (const { out: commits } of each) if (commits.length >= limit) from = Math.max(from, Date.parse(commits[commits.length - 1]!.date));
  const events = each
    .flatMap(({ w, out }) => out.map((x) => ({ x, w })))
    .filter((e) => Date.parse(e.x.date) >= from)
    .sort((a, b) => Date.parse(b.x.date) - Date.parse(a.x.date));
  return { events, more: from > -Infinity };
}

export interface FeedFilter {
  kind: "all" | "people" | "agents";
  /** An author's email */
  who: string;
  /** A workspace's id, when the list mixes several */
  ws: string;
}

/**
 * The filters, and the list under them that follows them. With `workspaces`, the list mixes them: each change says
 * which one it is in, and there is a filter for it.
 */
export function feed(events: FeedEvent[], f: FeedFilter, o: { workspaces?: WorkspaceInfo[]; empty: string }): { form: HTMLFormElement; list: HTMLElement } {
  const people = [...new Map(events.map(({ x }) => [x.author.email, x.author.name || x.author.email])).entries()];
  if (f.who && !people.some(([e]) => e === f.who)) f.who = "";
  if (f.ws && !o.workspaces?.some((w) => w.slug === f.ws)) f.ws = "";
  const list = h("div", {});
  const draw = () => {
    const shown = events.filter(
      ({ x, w }) => (f.kind === "all" || (f.kind === "agents") === !!x.trailers.Agent) && (!f.who || x.author.email === f.who) && (!f.ws || w?.slug === f.ws),
    );
    clear(list);
    if (!shown.length) {
      list.appendChild(
        h(
          "div",
          { class: "panel" },
          h("strong", {}, events.length ? "No changes match" : "No changes yet"),
          h("p", { class: "muted" }, events.length ? "Change the filters to see more." : o.empty),
        ),
      );
      return;
    }
    const groups: Array<[string, FeedEvent[]]> = [];
    for (const e of shown) {
      const d = dayLabel(e.x.date);
      if (!groups.length || groups[groups.length - 1]![0] !== d) groups.push([d, []]);
      groups[groups.length - 1]![1].push(e);
    }
    for (const [d, es] of groups) list.append(h("h3", { class: "day" }, d), eventList(es));
  };
  const select = (id: string, label: string, value: string, options: Array<[string, string]>, set: (v: string) => void) => {
    const s = h("select", { id }, options.map(([v, t]) => h("option", { value: v, selected: v === value }, t)));
    s.addEventListener("change", () => {
      set(s.value);
      draw();
    });
    return h("label", { for: id }, label, s);
  };
  const form = h(
    "form",
    { class: "inline-form activity-filters" },
    select("f-kind", "Made by", f.kind, [["all", "People and agents"], ["people", "People"], ["agents", "Agents"]], (v) => (f.kind = v as FeedFilter["kind"])),
    select("f-who", "Person", f.who, [["", "Anyone"], ...people], (v) => (f.who = v)),
    o.workspaces ? select("f-ws", "Workspace", f.ws, [["", "All workspaces"], ...o.workspaces.map((w): [string, string] => [w.slug, w.name])], (v) => (f.ws = v)) : null,
  );
  form.addEventListener("submit", (e) => e.preventDefault());
  draw();
  return { form, list };
}
