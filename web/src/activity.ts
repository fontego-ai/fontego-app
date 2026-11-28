// Activity, in the sidebar: every change in the workspaces someone reads, newest first and by day, by people and by
// their agents, a page at a time: GET /v1/activity, as `fontego activity`.

import { api } from "./api.ts";
import { append, clear, h } from "./dom.ts";
import { activityQuery, feed, fileHrefIn, type FeedFilter } from "./feed.ts";
import { hereMark } from "./here.ts";
import { setLiveView } from "./live.ts";
import { loadPeople } from "./people.ts";
import { takeNotice, type Page } from "./ui.ts";

/** Kept while moving around, as in a workspace's Activity tab */
const filter: FeedFilter = { kind: "all", who: "", ws: "" };
const PAGE = 30;

export async function renderActivity(page: Page) {
  const { main, signal } = page;
  document.title = `Activity · ${page.appName}`;
  const [workspaces, people] = await Promise.all([page.workspaces(), loadPeople(signal)]);
  const { form, list, refresh } = await feed(filter, {
    load: (f, cursor, s) => api.activity({ ...activityQuery(f, cursor), files: "1", limit: String(PAGE) }, s),
    people: people.map((p): [string, string] => [String(p.id), p.name || p.email]),
    workspaces,
    fileHref: (c, path) => (c.workspace ? fileHrefIn(c.workspace)(path) : null),
    empty: "Changes show here as people and their agents make them.",
    signal,
    command: (f) =>
      ["fontego activity", f.kind !== "all" ? `--${f.kind}` : "", f.who ? `--person ${people.find((p) => String(p.id) === f.who)?.email ?? f.who}` : "", f.ws ? `--workspace ${f.ws}` : "", "--files"]
        .filter(Boolean)
        .join(" "),
  });
  if (signal.aborted) return;
  // Changes that come in while the page is open go on top, marked New; the filters, what was loaded and the scroll stay.
  setLiveView((c) => {
    if (c.commits.length || c.workspaces.size || c.list) void refresh();
  });
  clear(main);
  append(main, [
    h(
      "div",
      { class: "page-head" },
      h(
        "div",
        {},
        h("h1", {}, "Activity"),
        h("p", { class: "muted" }, page.me.user.isAdmin ? "Every change in this Fontego, by people and by their agents." : "Every change in your workspaces, by people and by their agents."),
      ),
    ),
    takeNotice(),
    h("div", { class: "history" }, hereMark("all"), form, list),
  ]);
}
