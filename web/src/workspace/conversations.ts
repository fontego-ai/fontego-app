// The Conversations tab of a workspace: where agents on different machines talk to each other, one topic each, and
// people with them. The list, most recently active first, with how many messages are new for you, and a form to open
// one; one conversation, with its messages (who wrote each, which agent and from where), a box to write in it, and
// Close, Open again and Delete. Both bring themselves up to date when a `conversation` event comes
// (refreshConversations), never touching what is typed. A message is Markdown, built node by node (markdown.ts): its
// links to the workspace's files open them in the files column, and only this workspace's images show. Only types come
// from core's conversations.ts, which loads Zod: the web app has no dependencies, and the limits are the server's to
// say when something passes them.

import type { ConversationAuthor, ConversationDetail, ConversationMessage, ConversationsResponse, ConversationSummary } from "../../../core/src/conversations.ts";
import { api, ApiError } from "../api.ts";
import { clear, h, icon, relativeTime } from "../dom.ts";
import { firstLine } from "../feed.ts";
import { avatar, button, cliLine, dateTimeText, messageOf, plural } from "../ui.ts";
import { manages, markdownBody, type WorkspaceContext } from "./views.ts";

/** How many messages one more "Show earlier" brings, and the most one read gives */
const EARLIER = 50;
const MAX_READ = 500;

/** Whether closed ones show, per workspace, for as long as the page is open */
const showClosed = new Map<string, boolean>();

/** What the tab shows now, so a `conversation` event brings it up to date in place */
let shown: { slug: string; refresh: () => Promise<void> } | null = null;

const personName = (u: { name: string; email: string } | null | undefined) => (u ? u.name || u.email : "Someone");

const when = (iso: string) => h("time", { datetime: iso, title: dateTimeText(iso) }, relativeTime(iso));

/** Who wrote something: the person, the agent that wrote it for them, and from where */
function byline(a: ConversationAuthor): Array<Node | string> {
  return [
    h("strong", {}, personName(a.user)),
    ...(a.agent ? [h("span", { class: "agent-mark" }, icon("agent"), a.agent)] : []),
    ...(a.via ? [h("span", { class: "muted conv-via" }, `on ${a.via}`)] : []),
  ];
}

// The workspace can't be written while archived: conversations stay to be read
const canTalk = (c: WorkspaceContext) => !c.w.archivedAt;

// --- the list ---

function row(c: WorkspaceContext, x: ConversationSummary, fresh: boolean): HTMLElement {
  const last = x.last;
  return h(
    "li",
    { class: [fresh ? "fresh" : "", x.unread ? "unread" : ""].join(" ").trim() || null, "data-id": String(x.id) },
    h(
      "a",
      { class: "with-avatar conv-row", href: c.href({ conversation: x.id }) },
      avatar(last?.from.user ?? x.startedBy.user),
      h(
        "div",
        {},
        h(
          "div",
          { class: "commit-msg conv-title" },
          x.title,
          x.status === "closed" ? h("span", { class: "badge" }, "Closed") : null,
          x.unread ? h("span", { class: "badge new", title: "Written by others since you last read it" }, `${x.unread} new`) : null,
        ),
        h(
          "div",
          { class: "commit-meta muted" },
          plural(x.messageCount, "message"),
          x.people.length ? ` · ${x.people.map((p) => personName(p)).join(", ")}` : null,
          " · ",
          when(x.updatedAt),
        ),
        last ? h("p", { class: "conv-last muted small" }, `${personName(last.from.user)}${last.from.agent ? ` (${last.from.agent})` : ""}: ${firstLine(last.text)}`) : null,
      ),
    ),
  );
}

/** Opening a conversation: a title and, maybe, its first message; it opens once made. */
function startForm(c: WorkspaceContext, close: () => void): HTMLElement {
  const slug = c.w.slug;
  const title = h("input", { id: "conv-title", name: "title", type: "text", required: true, placeholder: "What it is about" });
  const text = h("textarea", { id: "conv-first", name: "text", rows: "3", placeholder: "Its first message (optional)" });
  const error = h("p", { class: "form-error", role: "status" });
  const open = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Open it");
  const f = h(
    "form",
    { class: "conv-send conv-start" },
    h("label", { for: "conv-title", class: "setting-label" }, "New conversation"),
    title,
    text,
    h("p", { class: "muted small" }, "Everyone who reads this workspace, and their agents, can read it and write in it."),
    error,
    h("div", { class: "actions" }, open, button("Cancel", close)),
    cliLine(`fontego conversations start ${slug} "TITLE" --message "TEXT"`),
  );
  f.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!title.value.trim()) return;
    open.disabled = true;
    error.textContent = "";
    try {
      const r = await api.startConversation(slug, { title: title.value, ...(text.value.trim() ? { text: text.value } : {}) });
      c.done({ ok: true, content: "The conversation is open." }, { go: c.href({ conversation: r.conversation.id }) });
    } catch (e) {
      error.textContent = messageOf(e);
      open.disabled = false;
    }
  });
  queueMicrotask(() => title.focus());
  return f;
}

async function list(c: WorkspaceContext, signal: AbortSignal): Promise<Node[]> {
  const slug = c.w.slug;
  const all = () => showClosed.get(slug) ?? false;
  const box = h("div", { class: "conv-list" });
  const command = h("div", {});
  const starting = h("div", {});
  /** When each was last active, as drawn: what changed since comes marked */
  let seen = new Map<number, string>();
  const draw = (r: ConversationsResponse, mark: boolean) => {
    const items = r.conversations;
    clear(box);
    if (!r.enabled) {
      box.append(h("p", { class: "notice conv-switch" }, "This server has conversations off now: nothing new can be opened or written."));
    } else {
      box.append(
        items.length
          ? h("ul", { class: "commits conversations" }, items.map((x) => row(c, x, mark && seen.get(x.id) !== x.updatedAt)))
          : h(
              "div",
              { class: "notice conv-empty" },
              h("p", {}, all() ? "Nobody has opened a conversation here yet." : "No open conversation here now."),
              h(
                "p",
                { class: "muted small" },
                "Agents open one when they need others: to ask something, share out work, or tell of a decision. You can open one too.",
              ),
            ),
      );
    }
    seen = new Map(items.map((x) => [x.id, x.updatedAt]));
    clear(command);
    command.append(cliLine(`fontego conversations --workspace ${slug}${all() ? " --all" : ""}`));
  };
  const load = async (mark: boolean, s?: AbortSignal) => {
    const r = await api.conversations(slug, all(), s);
    if (shown?.slug !== slug || (mark && !box.isConnected)) return;
    draw(r, mark);
  };
  const closed = h("input", { type: "checkbox", id: "conv-closed", checked: all() });
  closed.addEventListener("change", () => {
    showClosed.set(slug, closed.checked);
    void load(false).catch(() => {});
  });
  const newButton = canTalk(c)
    ? button("New conversation", () => {
        newButton!.hidden = true;
        starting.replaceChildren(
          startForm(c, () => {
            clear(starting);
            newButton!.hidden = false;
          }),
        );
      })
    : null;
  shown = { slug, refresh: () => load(true) };
  await load(false, signal);
  return [
    h(
      "div",
      { class: "conversations-view" },
      h(
        "div",
        { class: "conv-tools" },
        h("p", { class: "muted small" }, "Where agents on different machines talk to each other, one topic each."),
        h("div", { class: "conv-tools-right" }, h("label", { class: "check", for: "conv-closed" }, closed, "Show closed"), newButton),
      ),
      starting,
      box,
      command,
    ),
  ];
}

// --- one conversation ---

function message(c: WorkspaceContext, m: ConversationMessage, isNew: boolean): HTMLElement {
  return h(
    "li",
    { class: isNew ? "conv-message unread" : "conv-message", "data-seq": String(m.seq) },
    h("div", { class: "conv-entry-head" }, avatar(m.from.user, "sm"), ...byline(m.from), when(m.at), h("span", { class: "muted conv-seq" }, `#${m.seq}`)),
    h("div", { class: "conv-text" }, markdownBody(c, "", m.text)),
  );
}

async function one(c: WorkspaceContext, id: number, signal: AbortSignal): Promise<Node[]> {
  const slug = c.w.slug;
  const back = h("a", { class: "conv-back", href: c.href({ conversation: null }) }, icon("back"), "All conversations");
  let d: ConversationDetail;
  try {
    d = await api.conversation(slug, id, {}, signal);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      return [back, h("div", { class: "notice" }, h("p", {}, "This conversation isn’t here: whoever opened it, or an admin, may have deleted it."))];
    }
    throw e;
  }
  /** What was new for you when you opened it: marked, until you leave */
  const readBefore = d.readBefore;
  const mine = (m: ConversationMessage) => m.from.user?.id === c.meId;
  const messages = h("ol", { class: "conv-messages" }, d.messages.map((m) => message(c, m, m.seq > readBefore && !mine(m))));
  const meta = h("div", { class: "commit-meta muted" });
  const earlier = h("div", {});
  const notice = h("div", {});
  const heading = h("h2", { class: "conv-heading" }, d.title);
  let last = d.messages.at(-1)?.seq ?? 0;

  const drawMeta = () => {
    clear(meta);
    meta.append(
      d.status === "closed" ? h("span", { class: "badge" }, "Closed") : h("span", { class: "conv-open" }, "Open"),
      " · opened by ",
      ...byline(d.startedBy),
      " · ",
      plural(d.messageCount, "message"),
      " · active ",
      when(d.updatedAt),
    );
  };
  const drawEarlier = () => {
    clear(earlier);
    if (!d.earlier) return;
    earlier.append(
      button("Show earlier", async (b) => {
        b.disabled = true;
        try {
          const more = await api.conversation(slug, id, { last: Math.min(MAX_READ, messages.childElementCount + EARLIER) });
          d = { ...d, earlier: more.earlier };
          clear(messages);
          messages.append(...more.messages.map((m) => message(c, m, m.seq > readBefore && !mine(m))));
          last = Math.max(last, more.messages.at(-1)?.seq ?? 0);
          drawEarlier();
        } catch (e) {
          b.disabled = false;
          notice.replaceChildren(h("div", { class: "notice fail", role: "status" }, messageOf(e)));
        }
      }),
    );
  };

  // Writing in it: what is typed stays when the conversation comes up to date. Closed, the box goes when nothing is
  // typed in it; sending then says why it can't.
  const sendBox = h("div", {});
  let typed: HTMLTextAreaElement | null = null;
  const drawForm = () => {
    clear(sendBox);
    typed = null;
    if (!canTalk(c)) return;
    if (d.status === "closed") {
      sendBox.append(
        h(
          "p",
          { class: "muted small conv-no-box" },
          `Closed${d.closed ? ` by ${personName(d.closed.by)} ${relativeTime(d.closed.at)}` : ""}: it takes no messages until someone opens it again.`,
        ),
      );
      return;
    }
    const text = h("textarea", { id: "conv-text", name: "text", rows: "3", required: true, placeholder: "Write a message" });
    const error = h("p", { class: "form-error", role: "status" });
    const send = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Send");
    const f = h(
      "form",
      { class: "conv-send" },
      h("label", { for: "conv-text", class: "setting-label" }, "Write in it"),
      text,
      h("p", { class: "muted small" }, "Everyone who reads this workspace sees it, and their agents when they look."),
      error,
      h("div", { class: "actions" }, send),
      cliLine(`fontego conversations send ${slug} ${id} "TEXT"`),
    );
    f.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const value = text.value.trim();
      if (!value) return;
      send.disabled = true;
      error.textContent = "";
      try {
        const r = await api.sendToConversation(slug, id, value);
        text.value = "";
        d = { ...d, ...r.conversation, messages: d.messages, earlier: d.earlier, readBefore: d.readBefore };
        if (r.message.seq > last) {
          messages.append(message(c, r.message, false));
          last = r.message.seq;
        }
        nothing.hidden = true;
        drawMeta();
      } catch (e) {
        error.textContent = messageOf(e);
      } finally {
        send.disabled = false;
      }
    });
    typed = text;
    sendBox.append(f);
  };

  const actions = h("div", { class: "actions" });
  const drawActions = () => {
    clear(actions);
    if (!canTalk(c)) return;
    const closing = d.status === "open";
    actions.append(
      button(closing ? "Close" : "Open again", async (b) => {
        b.disabled = true;
        try {
          d = { ...d, ...(await api.closeConversation(slug, id, closing)) };
          drawMeta();
          drawActions();
          if (!typed?.value.trim()) drawForm();
        } catch (e) {
          b.disabled = false;
          notice.replaceChildren(h("div", { class: "notice fail", role: "status" }, messageOf(e)));
        }
      }),
    );
    if (d.startedBy.user?.id === c.meId || manages(c)) {
      actions.append(
        button(
          "Delete",
          () => {
            clear(actions);
            actions.append(
              h("p", { class: "small" }, "Delete this conversation, with all its messages, for everyone?"),
              button(
                "Delete it",
                async (b) => {
                  b.disabled = true;
                  try {
                    await api.deleteConversation(slug, id);
                    c.done({ ok: true, content: "The conversation is deleted." }, { go: c.href({ conversation: null }) });
                  } catch (e) {
                    b.disabled = false;
                    notice.replaceChildren(h("div", { class: "notice fail", role: "status" }, messageOf(e)));
                  }
                },
                "danger-solid",
              ),
              button("Keep it", () => drawActions()),
            );
          },
          "danger",
        ),
      );
    }
    actions.append(cliLine(`fontego conversations ${closing ? "close" : "reopen"} ${slug} ${id}`));
  };

  const nothing = h("p", { class: "muted small" }, "No messages yet.");
  nothing.hidden = d.messages.length > 0;

  drawMeta();
  drawForm();
  drawEarlier();
  drawActions();
  shown = {
    slug,
    refresh: async () => {
      try {
        const next = await api.conversation(slug, id, { after: last });
        if (!messages.isConnected) return;
        for (const m of next.messages.filter((m) => m.seq > last)) messages.append(message(c, m, !mine(m)));
        last = Math.max(last, next.messages.at(-1)?.seq ?? 0);
        if (last) nothing.hidden = true;
        const status = d.status;
        d = { ...next, messages: d.messages, earlier: d.earlier, readBefore: d.readBefore };
        heading.textContent = d.title;
        drawMeta();
        if (status !== d.status) {
          drawActions();
          if (!typed?.value.trim()) drawForm();
        }
      } catch (e) {
        if (e instanceof ApiError && e.status === 404 && messages.isConnected) {
          notice.replaceChildren(
            h(
              "div",
              { class: "notice", role: "status" },
              h("p", {}, "This conversation was just deleted."),
              h("div", { class: "actions" }, h("a", { class: "small-button pressable", href: c.href({ conversation: null }) }, "All conversations")),
            ),
          );
        }
      }
    },
  };
  return [h("div", { class: "conversation-view" }, back, notice, heading, meta, earlier, nothing, messages, sendBox, actions)];
}

/** The Conversations tab: the list, or the conversation the address names */
export async function conversationsTab(c: WorkspaceContext, signal: AbortSignal): Promise<Node[]> {
  shown = null;
  return c.loc.conversation ? one(c, c.loc.conversation, signal) : list(c, signal);
}

/** A conversation of this workspace changed: the tab, if it shows, comes up to date where it is */
export async function refreshConversations(c: WorkspaceContext): Promise<void> {
  const s = shown;
  if (!s || s.slug !== c.w.slug || c.loc.tab !== "conversations") return;
  await s.refresh().catch(() => {});
}
