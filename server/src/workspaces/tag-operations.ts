// The tags of workspaces: the ones in use among those you see, and adding or taking away one. A workspace's whole list
// is changed with PATCH /workspaces/{workspace} (operations.ts). The rules are in tags.ts and core's normalizeTag.

import { MAX_TAGS, type TagsResponse, type WorkspaceInfo } from "@fontego/core";
import { ApiError } from "../errors.ts";
import { WORKSPACE } from "../http/args.ts";
import { answer, operation } from "../http/operation.ts";
import { workspacesChanged } from "../live/live.ts";
import { tagFrom, tagsFor } from "./tags.ts";
import { workspaceInfo } from "./workspaces.ts";

const TAG = { name: "TAG", to: "path.tag", description: "Written as you like: it is kept in lowercase, with dashes (Q4 planning is q4-planning)" } as const;
const tagsLine = { kind: "message", text: "Tags of {slug}: {tags|join|dash}" } as const;

export const tagOperations = [
  operation({
    method: "GET",
    path: "/tags",
    summary: "The tags of the workspaces you see, by name, each with how many of them have it",
    access: "user",
    cli: {
      command: {
        name: "tags",
        summary: "The tags of your workspaces, and how many have each",
        group: "Explore",
        output: {
          kind: "table",
          rows: "tags",
          columns: [
            { header: "TAG", value: "{name}" },
            { header: "WORKSPACES", value: "{workspaces}" },
          ],
          empty: "(none of your workspaces has tags yet)",
        },
      },
    },
    answers: answer<TagsResponse>(),
    handler: ({ ctx, me }) => tagsFor(ctx.workspaces, me),
  }),

  operation({
    method: "PUT",
    path: "/workspaces/{workspace}/tags/{tag}",
    summary: `Add a tag to a workspace, at the end of its tags (at most ${MAX_TAGS}); nothing changes if it has it`,
    access: { workspace: "admin" },
    cli: {
      command: {
        name: "workspace tag",
        summary: "Add a tag to a workspace",
        group: "Workspaces",
        args: [WORKSPACE, TAG],
        output: tagsLine,
      },
    },
    mcp: { destructive: false },
    answers: answer<WorkspaceInfo>(),
    handler: ({ ctx, workspace, params }) => {
      const tag = tagFrom(params.tag);
      const r = ctx.workspaces.addTag(workspace.row.id, tag);
      if (r === "full") {
        throw new ApiError(
          422,
          "too_many_tags",
          `"${workspace.row.slug}" has ${MAX_TAGS} tags already, the most a workspace can have.`,
          `Take one away first: fontego workspace untag ${workspace.row.slug} TAG.`,
        );
      }
      if (r === "added") workspacesChanged(ctx, workspace.row.slug);
      return workspaceInfo(ctx, ctx.workspaces.get(workspace.row.slug)!, workspace.role);
    },
  }),

  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/tags/{tag}",
    summary: "Take a tag away from a workspace; the answer is the same whether it had it or not",
    access: { workspace: "admin" },
    cli: {
      command: {
        name: "workspace untag",
        summary: "Take a tag away from a workspace",
        group: "Workspaces",
        args: [WORKSPACE, TAG],
        output: tagsLine,
      },
    },
    answers: answer<WorkspaceInfo>(),
    handler: ({ ctx, workspace, params }) => {
      if (ctx.workspaces.removeTag(workspace.row.id, tagFrom(params.tag))) workspacesChanged(ctx, workspace.row.slug);
      return workspaceInfo(ctx, ctx.workspaces.get(workspace.row.slug)!, workspace.role);
    },
  }),
];
