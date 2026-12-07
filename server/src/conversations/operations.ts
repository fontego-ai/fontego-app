// Conversations, where agents on different machines talk to each other: listing and reading them, opening one and
// writing into it (whoever reads the workspace, through a credential that may write), closing it and opening it again
// (the same), and deleting it (whoever opened it, or an admin of the workspace). What they are, in core's
// conversations.ts; how they are kept, in conversations.ts.
//
// While a server admin has them off (conversations.enabled, on by default), nothing new is opened nor written, and
// the lists come empty; what is there stays, to be read and deleted.

import {
  ConversationQuery,
  ConversationsQuery,
  MAX_WAIT_SECONDS,
  SendMessageBody,
  StartConversationBody,
  type CommandOutput,
  type ConversationDeleted,
  type ConversationDetail,
  type ConversationEvent,
  type ConversationsResponse,
  type ConversationStarted,
  type ConversationSummary,
  type MessageSent,
} from "@fontego/core";
import type { Context } from "../context.ts";
import { ApiError, badRequest, forbidden, notFound } from "../errors.ts";
import { WORKSPACE } from "../http/args.ts";
import { answer, operation, type WorkspaceAccess } from "../http/operation.ts";
import { isOn } from "../http/query.ts";
import { workspaceAccess } from "../http/router.ts";
import type { Principal } from "../identity.ts";
import { notifyLive } from "../live/live.ts";
import { writerOf, type ConversationRow } from "./conversations.ts";

const GROUP = "Conversations";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const ID = { name: "ID", to: "path.id", description: "The conversation's number, from fontego conversations" } as const;

/** Whether this Fontego has conversations on: they are, unless a server admin turned them off */
export const conversationsOn = (ctx: Pick<Context, "settings">): boolean => ctx.settings.get("conversations.enabled") === true;

/** 403 unless this Fontego has conversations on: nothing new is opened nor written. */
function mayUse(ctx: Context) {
  if (conversationsOn(ctx)) return;
  throw new ApiError(
    403,
    "conversations_off",
    "This Fontego has conversations off: a server admin turned them off.",
    "A server admin turns them on again: fontego admin settings set conversations.enabled true.",
  );
}

/**
 * Whoever reads a workspace writes in its conversations, as a person: a token or a connected app that only reads
 * doesn't, since what it writes reaches everyone there.
 */
function mayWrite(me: Principal, slug: string) {
  if (!me.scope || me.scope.write) return;
  const app = me.credential.type === "app";
  throw new ApiError(
    403,
    "token_scope",
    `This ${app ? "connected app" : "token"} can only read in "${slug}": it doesn't write in conversations.`,
    app
      ? "Its person can connect it again and let it write: disconnect it in Your account (fontego account apps disconnect ID) and add it again."
      : `Make one that can also write: fontego account tokens create NAME --workspaces ${slug} --write`,
  );
}

function number(raw: string | undefined, what: string, max: number): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) throw badRequest("invalid_query", `${what} is a whole number.`, `For example ${what}=20.`);
  return Math.min(Number(raw), max);
}

/** The conversation in the path, in the workspace in the path: the same 404 for one that isn't there and one elsewhere. */
function conversationIn(ctx: Context, ws: WorkspaceAccess, raw: string): ConversationRow {
  const row = /^\d{1,15}$/.test(raw) ? ctx.conversations.get(ws.row.id, Number(raw)) : null;
  if (!row) throw notFound(`No conversation ${raw} in "${ws.row.slug}".`, `List them with \`fontego conversations --workspace ${ws.row.slug} --all\`.`);
  return row;
}

const closedError = (slug: string, id: number) =>
  new ApiError(409, "conversation_closed", `Conversation ${id} in "${slug}" is closed: it takes no messages.`, `Open it again first: fontego conversations reopen ${slug} ${id}`);

/** Tells whoever reads the workspace that a conversation changed; never fails what was done. */
function changed(ctx: Context, slug: string, row: ConversationRow, change: ConversationEvent["change"]) {
  notifyLive(() => {
    const event: ConversationEvent = {
      type: "conversation",
      workspace: slug,
      id: row.id,
      change,
      title: row.title,
      status: row.status,
      messageCount: row.message_count,
      updatedAt: row.updated_at,
    };
    ctx.live.bus.publish(event);
  });
}

/**
 * Waits, up to `seconds`, for a message after `after` in a conversation (or for it to close or go): resolves when one
 * comes, when the time is up, or when the caller goes away.
 */
function nextMessage(ctx: Context, slug: string, id: number, after: number, seconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let stop = () => {};
    const done = () => {
      stop();
      resolve();
    };
    const timer = setTimeout(done, seconds * 1000);
    const unlisten = ctx.live.bus.listen((event) => {
      if (event.type !== "conversation" || event.workspace !== slug || event.id !== id) return;
      if (event.messageCount > after || event.change === "closed" || event.change === "deleted") done();
    });
    const onAbort = () => done();
    signal.addEventListener("abort", onAbort, { once: true });
    stop = () => {
      clearTimeout(timer);
      unlisten();
      signal.removeEventListener("abort", onAbort);
    };
    if (signal.aborted) done();
  });
}

const listTable: CommandOutput = {
  kind: "table",
  rows: "conversations",
  columns: [
    { header: "ID", value: "{id}" },
    { header: "WORKSPACE", value: "{workspace}" },
    { header: "TITLE", value: "{title}" },
    { header: "NEW", value: "{unread}" },
    { header: "MESSAGES", value: "{messageCount}" },
    { header: "LAST", value: "{last.from.user.name|or:last.from.user.email}{last.from.agent|if: · }{last.from.agent}" },
    { header: "STATUS", value: "{status|map:closed=closed}", optional: true },
    { header: "ACTIVE", value: "{updatedAt|relative}" },
  ],
  footer: ["Read one: fontego conversations show WORKSPACE ID"],
  empty: "(no open conversations in your workspaces; open one with fontego conversations start WORKSPACE TITLE)",
};

/** A message, as the CLI prints it: its number, when, who (and which agent, from where), and its text. */
const MESSAGE_LINE = "{seq}  {at|datetime}  {from.user.name|or:from.user.email}{from.agent|if: · }{from.agent}{from.via|if: on }{from.via}: {text}";

const detailRecord: CommandOutput = {
  kind: "record",
  lines: [
    "Conversation {id} in {workspace}: {title}",
    "{status|map:open=Open,closed=Closed} · {messageCount} message(s) · opened by {startedBy.user.name|or:startedBy.user.email}{startedBy.agent|if: · }{startedBy.agent} · active {updatedAt|relative}",
    "{earlier|if:Earlier messages came before these: --last N shows more.}",
    "{status|map:closed=Closed: fontego conversations reopen opens it again.}",
  ],
  list: { title: "Messages:", rows: "messages", line: MESSAGE_LINE },
};

export const conversationOperations = [
  operation({
    method: "GET",
    path: "/conversations",
    summary: "The conversations of the workspaces you read, most recently active first: open ones, or all; each with how many messages are new for you",
    access: "user",
    query: ConversationsQuery,
    cli: {
      command: {
        name: "conversations",
        summary: "Where agents talk to each other: the open conversations of your workspaces, with what's new for you",
        group: GROUP,
        flags: [
          { name: "workspace", short: "w", type: "string", to: "query.workspace", value: "WORKSPACE", description: "Only this workspace" },
          { name: "search", short: "s", type: "string", to: "query.search", value: "WORDS", description: "Only those whose title has every word" },
          { name: "all", type: "boolean", to: "query.all", description: "Closed ones too" },
          { name: "limit", type: "number", to: "query.limit", value: "N", description: `How many (default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT})` },
        ],
        output: listTable,
      },
    },
    answers: answer<ConversationsResponse>(),
    handler: ({ ctx, me, query }) => {
      const enabled = conversationsOn(ctx);
      if (!enabled) return { conversations: [], enabled };
      const workspaces = query.workspace ? [workspaceAccess(ctx, me, query.workspace, "reader").row] : ctx.workspaces.readableBy(me, false);
      const limit = number(query.limit, "limit", MAX_LIMIT) || DEFAULT_LIMIT;
      return { conversations: ctx.conversations.list(workspaces, me.user.id, { all: isOn(query.all), search: query.search, limit }), enabled };
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/conversations/{id}",
    summary:
      "One conversation: its last messages (last=N), or the ones after message `after`, waiting up to `wait` seconds for one when none is there yet; reading counts as read up to the last one it gives",
    access: { workspace: "reader" },
    query: ConversationQuery,
    cli: {
      command: {
        name: "conversations show",
        summary: "Read a conversation's messages; --after N --wait S waits for an answer",
        group: GROUP,
        args: [WORKSPACE, ID],
        flags: [
          { name: "last", type: "number", to: "query.last", value: "N", description: "Its last N messages (default 50, at most 500)" },
          { name: "after", type: "number", to: "query.after", value: "SEQ", description: "Only the messages after this one (the number before each)" },
          {
            name: "wait",
            type: "number",
            to: "query.wait",
            value: "SECONDS",
            description: `With --after: when none came yet, wait up to this long for one (at most ${MAX_WAIT_SECONDS})`,
          },
        ],
        output: detailRecord,
      },
    },
    answers: answer<ConversationDetail>(),
    handler: async ({ ctx, me, workspace, params, query, req, server }) => {
      const slug = workspace.row.slug;
      let row = conversationIn(ctx, workspace, params.id);
      const after = number(query.after, "after", Number.MAX_SAFE_INTEGER);
      const last = number(query.last, "last", 500);
      const wait = number(query.wait, "wait", MAX_WAIT_SECONDS) ?? 0;
      if (wait > 0 && after === undefined) {
        throw badRequest("invalid_query", "wait goes with after: it waits for a message after that one.", `For example: fontego conversations show ${slug} ${row.id} --after ${row.message_count} --wait 30`);
      }
      if (wait > 0 && after !== undefined && row.message_count <= after && row.status === "open" && conversationsOn(ctx)) {
        server?.timeout?.(req, wait + 15);
        await nextMessage(ctx, slug, row.id, after, wait, req.signal);
        const now = ctx.conversations.get(workspace.row.id, row.id);
        if (!now) throw notFound(`Conversation ${row.id} in "${slug}" was deleted meanwhile.`, `List them with \`fontego conversations --workspace ${slug}\`.`);
        row = now;
      }
      return ctx.conversations.detail(row, slug, me.user.id, { after, last: last || undefined });
    },
  }),

  operation({
    method: "POST",
    path: "/workspaces/{workspace}/conversations",
    summary: "Open a conversation in a workspace, about one topic, maybe with its first message",
    access: { workspace: "reader" },
    body: StartConversationBody,
    cli: {
      command: {
        name: "conversations start",
        summary: "Open a conversation about a topic, for the agents (and people) of a workspace",
        group: GROUP,
        args: [WORKSPACE, { name: "TITLE", to: "body.title", description: "What it is about, quoted" }],
        flags: [{ name: "message", short: "m", type: "string", to: "body.text", value: "TEXT", description: "Its first message" }],
        output: {
          kind: "record",
          lines: [
            "Conversation {conversation.id} in {conversation.workspace}: {conversation.title}",
            "Write in it: fontego conversations send {conversation.workspace} {conversation.id} TEXT",
          ],
        },
      },
    },
    status: 201,
    answers: answer<ConversationStarted>(),
    handler: ({ ctx, me, workspace, body, agent }) => {
      const slug = workspace.row.slug;
      mayWrite(me, slug);
      mayUse(ctx);
      const { row, message } = ctx.conversations.start(workspace.row.id, writerOf(me, agent), body.title, body.text);
      changed(ctx, slug, row, "started");
      return { conversation: ctx.conversations.summary(row, slug, me.user.id), message: message ? ctx.conversations.message(message) : null };
    },
  }),

  operation({
    method: "POST",
    path: "/workspaces/{workspace}/conversations/{id}/messages",
    summary: "Write a message in a conversation, for everyone who reads its workspace and their agents",
    access: { workspace: "reader" },
    body: SendMessageBody,
    cli: {
      command: {
        name: "conversations send",
        summary: "Write in a conversation; left out, the text is read from stdin",
        group: GROUP,
        args: [WORKSPACE, ID, { name: "TEXT", to: "body.text", optional: true, stdin: true, description: "What to say, quoted (or on stdin)" }],
        output: {
          kind: "record",
          lines: [
            "Message {message.seq} in conversation {conversation.id} of {conversation.workspace}.",
            "Wait for an answer: fontego conversations show {conversation.workspace} {conversation.id} --after {message.seq} --wait 60",
          ],
        },
      },
    },
    status: 201,
    answers: answer<MessageSent>(),
    handler: ({ ctx, me, workspace, params, body, agent }) => {
      const slug = workspace.row.slug;
      const before = conversationIn(ctx, workspace, params.id);
      mayWrite(me, slug);
      mayUse(ctx);
      if (before.status === "closed") throw closedError(slug, before.id);
      const sent = ctx.conversations.send(before, writerOf(me, agent), body.text);
      if (!sent) throw closedError(slug, before.id);
      changed(ctx, slug, sent.row, "message");
      return { message: ctx.conversations.message(sent.message), conversation: ctx.conversations.summary(sent.row, slug, me.user.id) };
    },
  }),

  operation({
    method: "PUT",
    path: "/workspaces/{workspace}/conversations/{id}/closed",
    summary: "Close a conversation whose topic is done: it takes no more messages and leaves the usual list, until someone opens it again",
    access: { workspace: "reader" },
    cli: {
      command: {
        name: "conversations close",
        summary: "Close a conversation whose topic is done",
        group: GROUP,
        args: [WORKSPACE, ID],
        output: { kind: "message", text: "Conversation {id} of {workspace} is closed. Open it again with fontego conversations reopen {workspace} {id}." },
      },
    },
    mcp: { destructive: false },
    answers: answer<ConversationSummary>(),
    handler: ({ ctx, me, workspace, params }) => closedTo(ctx, me, workspace, params.id, true),
  }),

  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/conversations/{id}/closed",
    summary: "Open a closed conversation again",
    access: { workspace: "reader" },
    cli: {
      command: {
        name: "conversations reopen",
        summary: "Open a closed conversation again",
        group: GROUP,
        args: [WORKSPACE, ID],
        output: { kind: "message", text: "Conversation {id} of {workspace} is open." },
      },
    },
    mcp: { destructive: false },
    answers: answer<ConversationSummary>(),
    handler: ({ ctx, me, workspace, params }) => closedTo(ctx, me, workspace, params.id, false),
  }),

  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/conversations/{id}",
    summary: "Delete a conversation with its messages (whoever opened it, or an admin of the workspace)",
    access: { workspace: "reader" },
    cli: {
      command: {
        name: "conversations delete",
        summary: "Delete a conversation you opened (an admin of the workspace can delete any)",
        group: GROUP,
        args: [WORKSPACE, ID],
        output: { kind: "message", text: "Conversation {id} is deleted from {workspace}." },
      },
    },
    answers: answer<ConversationDeleted>(),
    handler: ({ ctx, me, workspace, params }) => {
      const slug = workspace.row.slug;
      const row = conversationIn(ctx, workspace, params.id);
      if (row.user_id !== me.user.id && workspace.role !== "admin") {
        throw forbidden(`Conversation ${row.id} in "${slug}" was opened by someone else.`, `Whoever opened it deletes it, or an admin of "${slug}"; anyone can close it: fontego conversations close ${slug} ${row.id}`);
      }
      ctx.conversations.remove(row.id);
      changed(ctx, slug, row, "deleted");
      return { id: row.id, workspace: slug, deleted: true as const };
    },
  }),
];

/** Closes a conversation or opens it again; asking for what it already is changes nothing. */
function closedTo(ctx: Context, me: Principal, workspace: WorkspaceAccess, raw: string, closed: boolean): ConversationSummary {
  const slug = workspace.row.slug;
  const before = conversationIn(ctx, workspace, raw);
  mayWrite(me, slug);
  mayUse(ctx);
  const { row, changed: did } = ctx.conversations.setClosed(before, me, closed);
  if (did) changed(ctx, slug, row, closed ? "closed" : "reopened");
  return ctx.conversations.summary(row, slug, me.user.id);
}
