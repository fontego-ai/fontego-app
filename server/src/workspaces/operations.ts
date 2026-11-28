// Workspaces: listing, creating and describing them, and who is a member with which role.

import { CreateWorkspaceBody, SetMemberBody, UpdateWorkspaceBody, WorkspacesQuery, type CommandOutput, type WorkspaceInfo } from "@fontego/core";
import { ApiError, notFound } from "../errors.ts";
import { operation } from "../http/operation.ts";
import { workspaceInfo } from "./workspaces.ts";

const WORKSPACE = { name: "WORKSPACE", to: "path.workspace" } as const;

const membersTable: CommandOutput = {
  kind: "table",
  rows: "members",
  columns: [
    { header: "EMAIL", value: "{email}" },
    { header: "ROLE", value: "{role}" },
    { header: "NAME", value: "{name}" },
  ],
};

const editFlags = [
  { name: "name", type: "string", to: "body.name", value: "NAME", description: "Name people see" },
  { name: "description", type: "string", to: "body.description", value: "TEXT", description: "What it is for" },
  { name: "category", type: "string", to: "body.category", value: "CATEGORY", description: "Category it is listed under" },
] as const;

export const workspaceOperations = [
  operation({
    method: "GET",
    path: "/workspaces",
    summary: "The workspaces you can see, with your role in each",
    access: "user",
    query: WorkspacesQuery,
    cli: {
      command: {
        name: "workspaces",
        summary: "The workspaces you can see, with your role",
        group: "Explore",
        flags: [{ name: "category", type: "string", to: "query.category", value: "CATEGORY", description: "Only this category" }],
        output: {
          kind: "table",
          rows: "workspaces",
          columns: [
            { header: "WORKSPACE", value: "{slug}" },
            { header: "ROLE", value: "{role}" },
            { header: "CATEGORY", value: "{category|dash}" },
            { header: "NAME", value: "{name}" },
          ],
          empty: "(no workspaces for you yet)",
        },
      },
    },
    handler: async ({ ctx, me, query }) => {
      const out: WorkspaceInfo[] = [];
      for (const w of ctx.workspaces.list()) {
        if (query.category && w.category !== query.category) continue;
        const role = me.user.isAdmin ? "admin" : ctx.workspaces.roleOf(w.id, me.user.id);
        if (role) out.push(await workspaceInfo(ctx.repos, w, role));
      }
      return { workspaces: out };
    },
  }),

  operation({
    method: "POST",
    path: "/workspaces",
    summary: "Create a workspace; whoever creates it becomes its admin",
    access: "serverAdmin",
    body: CreateWorkspaceBody,
    status: 201,
    cli: {
      command: {
        name: "workspace create",
        summary: "Create a workspace; you become its admin",
        group: "Workspaces",
        admin: true,
        args: [{ name: "WORKSPACE", to: "body.slug", description: "Its id: lowercase letters, digits and dashes" }],
        flags: [...editFlags],
        output: { kind: "message", text: "Workspace {slug} created; you are its admin." },
      },
    },
    handler: async ({ ctx, me, body }) => {
      const taken = ctx.workspaces.get(body.slug);
      if (taken) {
        throw new ApiError(
          409,
          "exists",
          `Workspace "${body.slug}" already exists${taken.archived ? ", archived" : ""}.`,
          taken.archived ? `Bring it back with \`fontego admin workspaces unarchive ${body.slug}\`, or delete it for good first.` : undefined,
        );
      }
      await ctx.repos.create(body.slug);
      const row = ctx.workspaces.create(body.slug, body);
      ctx.workspaces.setMember(row.id, me.user.id, "admin");
      return workspaceInfo(ctx.repos, row, "admin");
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}",
    summary: "A workspace: description, category, your role and its last change",
    access: { workspace: "reader" },
    cli: {
      command: {
        name: "workspace info",
        aliases: ["info"],
        summary: "A workspace: description, category, your role and its last change",
        group: "Explore",
        args: [WORKSPACE],
        output: {
          kind: "record",
          lines: [
            "{name} ({slug})",
            "{description}",
            "category: {category|dash} · your role: {role} · head: {head|short|dash}",
            "last change: {updatedAt|datetime} by {updatedBy}",
          ],
        },
      },
    },
    handler: ({ ctx, workspace }) => workspaceInfo(ctx.repos, workspace.row, workspace.role),
  }),

  operation({
    method: "PATCH",
    path: "/workspaces/{workspace}",
    summary: "Change a workspace's name, description or category",
    access: { workspace: "admin" },
    body: UpdateWorkspaceBody,
    cli: {
      command: {
        name: "workspace edit",
        summary: "Change a workspace's name, description or category",
        group: "Workspaces",
        args: [WORKSPACE],
        flags: [...editFlags],
        output: { kind: "message", text: "Updated {slug}." },
      },
    },
    handler: ({ ctx, workspace, body }) => {
      ctx.workspaces.update(workspace.row.slug, body);
      return workspaceInfo(ctx.repos, ctx.workspaces.get(workspace.row.slug)!, workspace.role);
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/members",
    summary: "Who is in a workspace, with which role",
    access: { workspace: "reader" },
    cli: {
      command: {
        name: "members",
        summary: "Who is in a workspace, with which role",
        group: "Explore",
        args: [WORKSPACE],
        output: membersTable,
      },
    },
    handler: ({ ctx, workspace }) => ({ members: ctx.workspaces.members(workspace.row.id) }),
  }),

  operation({
    method: "PUT",
    path: "/workspaces/{workspace}/members/{email}",
    summary: "Give someone with an account a role in a workspace",
    access: { workspace: "admin" },
    body: SetMemberBody,
    cli: {
      command: {
        name: "members set",
        summary: "Give someone with an account a role in a workspace",
        group: "Workspaces",
        args: [WORKSPACE, { name: "EMAIL", to: "path.email" }, { name: "ROLE", to: "body.role", description: "reader, editor or admin" }],
        output: membersTable,
      },
    },
    handler: ({ ctx, workspace, params, body }) => {
      const user = ctx.users.byEmail(params.email);
      if (!user) throw notFound(`No user ${params.email}.`, "Only people with an account can join; a server admin creates accounts.");
      ctx.workspaces.setMember(workspace.row.id, user.id, body.role);
      return { members: ctx.workspaces.members(workspace.row.id) };
    },
  }),

  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/members/{email}",
    summary: "Take someone out of a workspace",
    access: { workspace: "admin" },
    cli: {
      command: {
        name: "members remove",
        summary: "Take someone out of a workspace",
        group: "Workspaces",
        args: [WORKSPACE, { name: "EMAIL", to: "path.email" }],
        output: { kind: "message", text: "{$EMAIL} is no longer in {$WORKSPACE}." },
      },
    },
    handler: ({ ctx, workspace, params }) => {
      const user = ctx.users.byEmail(params.email);
      if (!user) throw notFound(`No user ${params.email}.`);
      ctx.workspaces.removeMember(workspace.row.id, user.id);
      return { ok: true };
    },
  }),
];
