// The line that says what goes in each top-level folder of a workspace: reading them (any member), and setting or
// taking one away (its admins). Why they are data and what happens when a folder goes are in folders.ts.

import { FolderDescriptionBody, type CommandOutput, type FoldersResponse } from "@fontego/core";
import type { Context } from "../context.ts";
import { answer, operation } from "../http/operation.ts";
import { WORKSPACE } from "../http/args.ts";
import { foldersChanged } from "../live/live.ts";
import type { WorkspaceRow } from "./workspaces.ts";

const FOLDER = { name: "FOLDER", to: "path.folder", description: "A top-level folder, such as clients" } as const;
const GROUP = "Workspaces";

const foldersTable: CommandOutput = {
  kind: "table",
  rows: "folders",
  columns: [
    { header: "FOLDER", value: "{path}/{exists|map:false= (gone)}" },
    { header: "DESCRIPTION", value: "{description|dash}" },
  ],
  empty: "(no folders at the top yet)",
};

const folders = async (ctx: Context, row: WorkspaceRow): Promise<FoldersResponse> => ({ folders: await ctx.folders.list(row) });

export const folderOperations = [
  operation({
    method: "GET",
    path: "/workspaces/{workspace}/folders",
    summary: "The top-level folders of a workspace with the line that says what goes in each, then the lines whose folder is gone",
    access: { workspace: "reader" },
    cli: {
      command: {
        name: "workspace folders",
        summary: "The top-level folders of a workspace, and what goes in each",
        group: GROUP,
        args: [WORKSPACE],
        output: foldersTable,
      },
    },
    answers: answer<FoldersResponse>(),
    handler: ({ ctx, workspace }) => folders(ctx, workspace.row),
  }),

  operation({
    method: "PUT",
    path: "/workspaces/{workspace}/folders/{+folder}",
    summary: "Say what goes in a top-level folder: one line, on its tile and in fontego ls (the workspace's admins)",
    access: { workspace: "admin" },
    body: FolderDescriptionBody,
    cli: {
      command: {
        name: "workspace folders set",
        summary: "Say what goes in a top-level folder, in one line",
        group: GROUP,
        args: [WORKSPACE, FOLDER, { name: "DESCRIPTION", to: "body.description", description: "One line, quoted" }],
        output: { kind: "message", text: "{$FOLDER} in {$WORKSPACE} now says what goes in it." },
      },
    },
    answers: answer<FoldersResponse>(),
    handler: async ({ ctx, me, workspace, params, body }) => {
      await ctx.folders.set(workspace.row, params.folder, body.description, me.user.id);
      foldersChanged(ctx, workspace.row.slug);
      return folders(ctx, workspace.row);
    },
  }),

  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/folders/{+folder}",
    summary: "Take a top-level folder's description away, also one whose folder is gone; the folder and its files stay",
    access: { workspace: "admin" },
    cli: {
      command: {
        name: "workspace folders unset",
        summary: "Take a top-level folder's description away (the folder stays)",
        group: GROUP,
        args: [WORKSPACE, FOLDER],
        output: { kind: "message", text: "{$FOLDER} in {$WORKSPACE} has no description now." },
      },
    },
    answers: answer<FoldersResponse>(),
    handler: ({ ctx, workspace, params }) => {
      if (ctx.folders.remove(workspace.row, params.folder)) foldersChanged(ctx, workspace.row.slug);
      return folders(ctx, workspace.row);
    },
  }),
];
