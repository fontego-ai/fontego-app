// What happens now: a person's event stream, who is in each workspace, and announcing yourself in one.

import { ClearPresenceQuery, PathError, PresenceQuery, SetPresenceBody, type CommandOutput, type PresenceAnnouncement, type PresenceCleared, type PresenceResponse } from "@fontego/core";
import { badRequest } from "../errors.ts";
import { answer, operation } from "../http/operation.ts";
import { WORKSPACE } from "../http/args.ts";
import { workspaceAccess } from "../http/router.ts";
import { cleanPlace } from "./presence.ts";

const GROUP = "Live";

const hereTable: CommandOutput = {
  kind: "table",
  rows: "here",
  columns: [
    { header: "WORKSPACE", value: "{workspace}" },
    { header: "WHO", value: "{user.name|or:user.email}" },
    { header: "AGENT", value: "{agent|dash}" },
    { header: "DOING", value: "{doing}" },
    { header: "SINCE", value: "{since|datetime}" },
  ],
  empty: "(nobody is around)",
};

function place(raw: string | undefined): string | null {
  try {
    return cleanPlace(raw);
  } catch (e) {
    if (e instanceof PathError) throw badRequest(e.code, e.message, e.hint);
    throw e;
  }
}

export const liveOperations = [
  operation({
    method: "GET",
    path: "/events",
    summary:
      "Server-Sent Events for you: ready (with who is around), then the commits of every workspace you read, who is in one each time that changes, changes in the workspaces you see, in your own preferences (to sessions only) and in people's accounts. No replay: on every ready, read again what you show",
    access: "user",
    cli: { builtins: ["events"] },
    mcp: { exempt: "a stream that stays open; a tool answers once" },
    handler: ({ req, ctx, me, server }) => {
      server?.timeout?.(req, 0);
      return ctx.live.streams.person(me);
    },
  }),

  operation({
    method: "GET",
    path: "/presence",
    summary: "Who is in your workspaces now, and what they are doing (workspace=WS: only in that one)",
    access: "user",
    query: PresenceQuery,
    cli: {
      command: {
        name: "who",
        summary: "Who is in your workspaces now, and what they are doing",
        group: GROUP,
        args: [{ name: "WORKSPACE", to: "query.workspace", optional: true, description: "Only this workspace" }],
        output: hereTable,
      },
    },
    answers: answer<PresenceResponse>(),
    handler: ({ ctx, me, query }) => {
      if (!query.workspace) return { here: ctx.live.presence.visibleTo(me) };
      const { row } = workspaceAccess(ctx, me, query.workspace, "reader");
      return { here: ctx.live.presence.in(row.slug) };
    },
  }),

  operation({
    method: "PUT",
    path: "/workspaces/{workspace}/presence",
    summary:
      "Show the others you are in a workspace and what you do there (working, editing or reading; a file or folder), for some minutes (15 by default, at most 120). A tab of a client gives its own id and renews it; without one, repeating it renews this credential's",
    access: { workspace: "reader" },
    body: SetPresenceBody,
    // Each open tab renews it every minute: rows that would say nothing in the access log.
    log: false,
    cli: {
      command: {
        name: "here",
        summary: "Show the others you are working in a workspace (or in a file or folder of it) for a while",
        group: GROUP,
        args: [WORKSPACE, { name: "PATH", to: "body.path", optional: true, description: "The file or folder (a folder ends in /)" }],
        flags: [
          { name: "doing", type: "string", to: "body.activity", value: "WHAT", description: "working (the default), editing or reading" },
          { name: "minutes", type: "number", to: "body.minutes", value: "N", description: "How long it shows unless you say it again (default 15, at most 120)" },
        ],
        output: { kind: "record", lines: ["In {workspace} you show as {you.doing} until {you.until|datetime}.", "Stop showing: fontego here clear {workspace}"] },
      },
    },
    mcp: { destructive: false },
    answers: answer<PresenceAnnouncement>(),
    handler: ({ ctx, me, workspace, body, agent }) => {
      const slug = workspace.row.slug;
      const you = ctx.live.presence.announce(slug, me, { activity: body.activity, path: place(body.path), tab: body.tab, minutes: body.minutes, agent });
      return { workspace: slug, you, here: ctx.live.presence.in(slug) };
    },
  }),

  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/presence",
    summary: "Stop showing in a workspace: a tab's announcement (tab=ID), or this credential's, with what its last writes show",
    access: { workspace: "reader" },
    query: ClearPresenceQuery,
    log: false,
    cli: {
      command: {
        name: "here clear",
        summary: "Stop showing in a workspace",
        group: GROUP,
        args: [WORKSPACE],
        output: { kind: "message", text: "You no longer show in {workspace}." },
      },
    },
    mcp: { destructive: false },
    answers: answer<PresenceCleared>(),
    handler: ({ ctx, me, workspace, query, agent }) => {
      const slug = workspace.row.slug;
      ctx.live.presence.clear(slug, me, { tab: query.tab || undefined, agent });
      return { workspace: slug, here: ctx.live.presence.in(slug) };
    },
  }),
];
