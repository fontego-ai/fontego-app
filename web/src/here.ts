// Who is here, on the page: the green dot beside a pinned workspace, "Ana is working here" on its card, how many
// workspaces have someone under the title of the home, "Here now: …" in a workspace's header, the Here now block of
// About, and "Working now:" on Activity. Each place is a mark in the page (data-here); paintHere fills every mark from
// what live.ts knows, so it survives any redraw and changes the moment someone comes or goes. A person doesn't see
// themself, only their agents.

import type { PresenceEntry, WorkspaceInfo } from "../../core/src/types.ts";
import { append, clear, h, icon } from "./dom.ts";
import { hereAll, hereIn } from "./live.ts";
import { hrefs } from "./routes.ts";
import { avatar, firstName } from "./ui.ts";

type Kind = "pin" | "card" | "count" | "head" | "about" | "all";

/** The workspaces this person sees, for their names and for counting */
let listed: () => WorkspaceInfo[] = () => [];
export const setHereWorkspaces = (fn: () => WorkspaceInfo[]) => (listed = fn);

const name = (e: PresenceEntry) => e.user.name || e.user.email;

/** "Ana Ruiz", or "Ana's agent" */
export const whoText = (e: PresenceEntry) => (e.agent ? `${firstName(name(e))}'s agent` : name(e));

/** The person, or their agent with its mark and its name in the tooltip */
const whoMark = (e: PresenceEntry): Node | string =>
  e.agent ? h("span", { class: "agent-mark", title: `${whoText(e)}, ${e.agent}` }, icon("agent"), whoText(e)) : name(e);

/** "Ana is working here", "Marc is reading here", or "3 here now" */
function cardText(list: PresenceEntry[]): string {
  if (list.length !== 1) return `${list.length} here now`;
  const e = list[0]!;
  const doing = e.activity === "working" ? "working" : e.activity === "editing" ? "editing" : "reading";
  return `${whoText(e)} is ${doing} here`;
}

function paint(el: HTMLElement) {
  const kind = el.dataset.here as Kind;
  const slug = el.dataset.ws ?? "";
  const here = kind === "all" || kind === "count" ? hereAll() : hereIn(slug);
  if (kind === "pin") {
    el.hidden = here.length === 0;
    return;
  }
  if (kind === "count") {
    const live = new Set(listed().filter((w) => !w.archivedAt).map((w) => w.slug));
    const n = new Set(here.map((e) => e.workspace).filter((w) => live.has(w))).size;
    el.textContent = n ? ` · people working in ${n} right now` : "";
    return;
  }
  clear(el);
  el.hidden = here.length === 0;
  if (!here.length) return;
  if (kind === "card") append(el, [h("span", { class: "live-dot" }), cardText(here)]);
  else if (kind === "head") append(el, [h("span", { class: "live-dot" }), `Here now: ${here.map(whoText).join(", ")}`]);
  else if (kind === "about") {
    append(el, [
      h("h2", {}, "Here now"),
      here.map((e) => h("div", { class: "person-cell" }, avatar(e.agent ? null : e.user), h("div", {}, h("div", {}, whoMark(e)), h("div", { class: "muted small" }, e.doing)))),
    ]);
  } else if (kind === "all") {
    const names = new Map(listed().map((w) => [w.slug, w.name]));
    append(el, [
      h("span", { class: "muted" }, "Working now:"),
      here.map((e) => h("a", { href: hrefs.workspace(e.workspace) }, h("span", { class: "live-dot" }), whoMark(e), h("span", { class: "muted" }, `in ${names.get(e.workspace) ?? e.workspace}`))),
    ]);
  }
}

const SHAPES: Record<Kind, { tag: "span" | "p" | "div"; cls: string; attrs?: Record<string, string> }> = {
  pin: { tag: "span", cls: "live-dot", attrs: { title: "Someone is working here now" } },
  card: { tag: "p", cls: "card-live" },
  count: { tag: "span", cls: "" },
  head: { tag: "span", cls: "here" },
  about: { tag: "div", cls: "side-block blk-here" },
  all: { tag: "div", cls: "here-list", attrs: { "aria-label": "Working now" } },
};

/** A place that shows who is here (in one workspace, or in all for "count" and "all"), filled at once. */
export function hereMark(kind: Kind, slug: string | null = null): HTMLElement {
  const shape = SHAPES[kind];
  const el = h(shape.tag, { class: shape.cls || null, "data-here": kind, "data-ws": slug, ...shape.attrs });
  paint(el);
  return el;
}

/** Fills every mark again: someone came, went, or does something else. */
export function paintHere(root: ParentNode = document) {
  for (const el of root.querySelectorAll<HTMLElement>("[data-here]")) paint(el);
}
