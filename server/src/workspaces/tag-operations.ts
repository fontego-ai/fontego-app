// The tags of workspaces: the ones in use among those you see, and adding or taking away one. A workspace's whole list
// is changed with PATCH /workspaces/{workspace} (operations.ts). The rules are in tags.ts and core's normalizeTag.
// A server admin also sees every tag of the instance and renames or removes one in every workspace at once.

import { MAX_TAGS, RenameTagBody, type AdminTagsResponse, type TagChange, type TagsResponse, type WorkspaceInfo } from "@fontego/core";
import { ApiError } from "../errors.ts";
import { WORKSPACE } from "../http/args.ts";
import { answer, operation } from "../http/operation.ts";
import { manyWorkspacesChanged, workspacesChanged } from "../live/live.ts";
import { allTags, tagFrom, tagsFor } from "./tags.ts";
import { workspaceInfo } from "./workspaces.ts";

const TAG = { name: "TAG", to: "path.tag", description: "Written as you like: it is kept in lowercase, with dashes (Q4 planning is q4-planning)" } as const;
const tagsLine = { kind: "message", text: "Tags of {slug}: {tags|join|dash}" } as const;

const ADMIN_GROUP = "Server admin";
/** A tag of any workspace, picked from every tag of the instance: for server admins */
const ANY_TAG = { ...TAG, choices: { from: "/admin/tags", rows: "tags", value: "{name}", label: "{name} · {workspaces} workspaces" } } as const;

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
    method: "GET",
    path: "/admin/tags",
    summary: "Every tag of this Fontego, by name: how many workspaces have it, archived ones too, and how many of those are archived",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin tags",
        summary: "Every tag of every workspace, archived ones too",
        group: ADMIN_GROUP,
        admin: true,
        output: {
          kind: "table",
          rows: "tags",
          columns: [
            { header: "TAG", value: "{name}" },
            { header: "WORKSPACES", value: "{workspaces}" },
            { header: "ARCHIVED", value: "{archived}" },
          ],
          empty: "(no workspace has tags yet)",
        },
      },
    },
    answers: answer<AdminTagsResponse>(),
    handler: ({ ctx }) => allTags(ctx.workspaces),
  }),

  operation({
    method: "PATCH",
    path: "/admin/tags/{tag}",
    summary:
      "Rename a tag in every workspace that has it, archived ones too, where it was in each list; one that has the new name already keeps it once",
    access: "serverAdmin",
    body: RenameTagBody,
    cli: {
      command: {
        name: "admin tags rename",
        summary: "Rename a tag in every workspace that has it",
        group: ADMIN_GROUP,
        admin: true,
        args: [ANY_TAG, { name: "NEW", to: "body.name", description: "Its new name, kept the same way" }],
        output: { kind: "message", text: "Tag {tag} renamed to {to} in: {workspaces|join|dash}" },
      },
    },
    mcp: { destructive: false },
    answers: answer<TagChange>(),
    handler: ({ ctx, params, body }) => {
      const tag = tagFrom(params.tag);
      const changed = ctx.workspaces.replaceTag(tag, body.name);
      manyWorkspacesChanged(ctx, changed.map((w) => w.id));
      return { tag, to: body.name, workspaces: changed.map((w) => w.slug) };
    },
  }),

  operation({
    method: "DELETE",
    path: "/admin/tags/{tag}",
    summary: "Take a tag away from every workspace that has it, archived ones too; the answer is the same whether any had it or not",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin tags remove",
        summary: "Take a tag away from every workspace",
        group: ADMIN_GROUP,
        admin: true,
        args: [ANY_TAG],
        output: { kind: "message", text: "Tag {tag} taken away from: {workspaces|join|dash}" },
      },
    },
    answers: answer<TagChange>(),
    handler: ({ ctx, params }) => {
      const tag = tagFrom(params.tag);
      const changed = ctx.workspaces.replaceTag(tag, null);
      manyWorkspacesChanged(ctx, changed.map((w) => w.id));
      return { tag, to: null, workspaces: changed.map((w) => w.slug) };
    },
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
