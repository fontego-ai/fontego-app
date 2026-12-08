// Taking files and folders out of a workspace's whole history, for server admins: what it would take out, doing it,
// the removals of a workspace, undoing the last one from its copy, and dropping a copy before its date. The web app's
// Settings tab calls these same operations, and each has its fontego admin history command.

import { ConfirmBody, RemoveFromHistoryBody, type CommandOutput, type HistoryRemoval, type HistoryRemovalList } from "@fontego/core";
import type { Context } from "../context.ts";
import { notFound } from "../errors.ts";
import { ANY_WORKSPACE } from "../http/args.ts";
import { answer, operation } from "../http/operation.ts";
import { reply } from "../http/respond.ts";
import type { Principal } from "../identity.ts";
import type { Writer } from "../files/write.ts";
import type { WorkspaceRow } from "../workspaces/workspaces.ts";

const GROUP = "Server admin";

/** Any workspace, archived or not; 404 if there is none. */
function anyWorkspace(ctx: Context, slug: string): WorkspaceRow {
  const row = ctx.workspaces.get(slug);
  if (!row) throw notFound(`No workspace "${slug}".`, "List them with `fontego admin workspaces`.");
  return row;
}

function removalId(ctx: Context, row: WorkspaceRow, raw: string): number {
  const id = /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : null;
  if (id === null) throw notFound(`"${row.slug}" has no removal ${raw}.`, `List them with \`fontego admin history removals ${row.slug}\`.`);
  return id;
}

const writer = (me: Principal, client: string, agent: string | null): Writer => ({ user: me.user, by: me.credential, client, agent });

const REMOVAL_ARG = { name: "REMOVAL", to: "path.removal", description: "Its number, as fontego admin history removals lists it" } as const;

/** A removal, or what one would do, as a few lines. */
const removalOutput: CommandOutput = {
  kind: "record",
  lines: ["{summary}", "{missing|join|if:Not in its history, so nothing of them: }{missing|join}", "{sample|join|if:Some of the files: }{sample|join}", "{next}"],
};

export const removalOperations = [
  operation({
    method: "POST",
    path: "/admin/workspaces/{workspace}/history/removals",
    summary:
      "Take files or folders out of every commit of a workspace's history, for good: a secret, or what should never have gone in. Without confirm, only what it would take out (files, versions, size, commits that change). With it, a copy of the repository is kept to undo it (7 days by default), the workspace takes no writes while it runs, and every synced copy follows by itself, keeping what it has. It answers when done, or 202 while it runs",
    access: "serverAdmin",
    body: RemoveFromHistoryBody,
    cli: {
      command: {
        name: "admin history remove",
        summary: "Take files or folders out of a workspace's whole history (it says what first; --yes to do it)",
        group: GROUP,
        admin: true,
        args: [ANY_WORKSPACE, { name: "PATH", to: "body.paths", list: true, description: "A file, or a folder with everything in it, as the workspace has it" }],
        flags: [
          { name: "yes", type: "boolean", to: "body.confirm", description: "Do it, without asking: it rewrites every commit" },
          { name: "check", type: "boolean", to: "body.check", description: "Only say what it would take out" },
          { name: "keep-days", type: "number", to: "body.keepDays", value: "N", description: "Days the copy from before stays, to undo it: 0 to 30 (default 7; 0, none)" },
        ],
        confirm: { flag: "yes", check: "check", type: "{$WORKSPACE}" },
        output: removalOutput,
      },
    },
    mcp: { destructive: true },
    answers: answer<HistoryRemoval>(),
    handler: async ({ ctx, me, params, body, client, agent }) => {
      const row = anyWorkspace(ctx, params.workspace);
      if (!body.confirm || body.check) return ctx.removals.check(ctx, row, body.paths);
      const { removal, finished } = await ctx.removals.remove(ctx, row, body.paths, body.keepDays, writer(me, client, agent));
      return finished ? removal : reply(removal, 202);
    },
  }),

  operation({
    method: "GET",
    path: "/admin/workspaces/{workspace}/history/removals",
    summary: "What was taken out of a workspace's history, newest first: each removal, how it went, and its copy from before while it is kept",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin history removals",
        summary: "What was taken out of a workspace's history, and the copies to undo it",
        group: GROUP,
        admin: true,
        args: [ANY_WORKSPACE],
        output: {
          kind: "table",
          rows: "removals",
          columns: [
            { header: "N", value: "{id}" },
            { header: "STATUS", value: "{status}" },
            { header: "PATHS", value: "{paths|join}" },
            { header: "TAKEN OUT", value: "{files} file(s), {bytes|bytes}" },
            { header: "WHEN", value: "{at|datetime}" },
            { header: "COPY UNTIL", value: "{copy.until|date|dash}" },
          ],
          empty: "(nothing was ever taken out of its history)",
        },
      },
    },
    answers: answer<HistoryRemovalList>(),
    handler: ({ ctx, params }) => {
      const row = anyWorkspace(ctx, params.workspace);
      return { workspace: row.slug, removals: ctx.removals.list(ctx, row) };
    },
  }),

  operation({
    method: "POST",
    path: "/admin/workspaces/{workspace}/history/removals/{removal}/undo",
    summary:
      "Put back what a removal took out, from its copy: the history as it was, with every commit written since on top. Only the last removal of the workspace, while its copy is kept. Answers when done, or 202 while it runs",
    access: "serverAdmin",
    body: ConfirmBody,
    cli: {
      command: {
        name: "admin history undo",
        summary: "Put back what the last removal took out of a workspace's history, from its copy",
        group: GROUP,
        admin: true,
        args: [ANY_WORKSPACE, REMOVAL_ARG],
        flags: [{ name: "yes", type: "boolean", to: "body.confirm", description: "Do it: every commit changes again" }],
        output: removalOutput,
      },
    },
    mcp: { destructive: true },
    answers: answer<HistoryRemoval>(),
    handler: async ({ ctx, me, params, client, agent }) => {
      const row = anyWorkspace(ctx, params.workspace);
      const { removal, finished } = await ctx.removals.undo(ctx, row, removalId(ctx, row, params.removal), writer(me, client, agent));
      return finished ? removal : reply(removal, 202);
    },
  }),

  operation({
    method: "DELETE",
    path: "/admin/workspaces/{workspace}/history/removals/{removal}/copy",
    summary: "Drop the copy kept from before a removal now, before its date (a secret that shouldn't stay anywhere): it can't be undone after",
    access: "serverAdmin",
    body: ConfirmBody,
    cli: {
      command: {
        name: "admin history drop-copy",
        summary: "Drop the copy from before a removal now: it can't be undone after",
        group: GROUP,
        admin: true,
        args: [ANY_WORKSPACE, REMOVAL_ARG],
        flags: [{ name: "yes", type: "boolean", to: "body.confirm", description: "Do it: the removal can't be undone after" }],
        output: { kind: "message", text: "The copy from before removal {id} of {workspace} is gone: it can't be undone any more." },
      },
    },
    answers: answer<HistoryRemoval>(),
    handler: async ({ ctx, params }) => {
      const row = anyWorkspace(ctx, params.workspace);
      return ctx.removals.dropCopy(ctx, row, removalId(ctx, row, params.removal));
    },
  }),
];
