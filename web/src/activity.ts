// Activity, in the sidebar: every change in the workspaces someone sees, newest first and by day, by people and by
// their agents. It is each workspace's history, put together.

import { append, clear, h } from "./dom.ts";
import { changesIn, feed, freshOnes, type FeedFilter } from "./feed.ts";
import { hereMark } from "./here.ts";
import { setLiveView } from "./live.ts";
import { button, takeNotice, type Page } from "./ui.ts";

/** Kept while moving around, as in a workspace's Activity tab */
const filter: FeedFilter = { kind: "all", who: "", ws: "" };
/** How many changes each workspace gives; Show older changes asks for more, up to the 500 the API gives at most */
let limit = 30;
const MAX = 500;

export async function renderActivity(page: Page) {
  const { main, signal } = page;
  document.title = `Activity · ${page.appName}`;
  const workspaces = await page.workspaces();
  const { events, more } = await changesIn(workspaces, limit, signal);
  if (signal.aborted) return;
  const { form, list, update } = feed(events, filter, { workspaces, empty: "Changes show here as people and their agents make them." });
  // Changes that come in while the page is open go on top, marked New; the filters and the scroll stay.
  let shown = events;
  const fresh = new Set<string>();
  let queue = Promise.resolve();
  setLiveView(() => {
    queue = queue.then(async () => {
      const now = await changesIn(await page.workspaces(), limit, signal).catch(() => null);
      if (!now || signal.aborted) return;
      freshOnes(shown, now.events, fresh);
      shown = now.events;
      update(now.events, fresh);
    });
  });
  const older =
    more && limit < MAX
    ? h(
        "p",
        { class: "more-changes" },
        button("Show older changes", async (b) => {
          b.disabled = true;
          limit = Math.min(MAX, limit * 2);
          await page.redraw();
        }),
      )
    : null;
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
    h("div", { class: "history" }, hereMark("all"), form, list, older),
  ]);
}
