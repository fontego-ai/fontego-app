// Workspaces: listing, creating and describing them, and who is a member with which role.

import {
  CreateWorkspaceBody,
  ROLES,
  SetMemberBody,
  UpdateWorkspaceBody,
  WorkspacesQuery,
  type CommandOutput,
  type MembersResponse,
  type TemplatesResponse,
  type WorkspaceDetails,
  type WorkspacesResponse,
} from "@fontego/core";
import { PERSON, personFrom } from "../accounts/operations.ts";
import { badRequest, notFound } from "../errors.ts";
import { answer, operation } from "../http/operation.ts";
import { WORKSPACE } from "../http/args.ts";
import { workspacesChanged } from "../live/live.ts";
import { checkCategory } from "./categories.ts";
import { checkIcon } from "./icons.ts";
import { hasTags } from "./tags.ts";
import { canonicalGitUrl, gitUrlProblem, publicHost, redactUrl } from "./git-source.ts";
import { createWorkspace, sourceFrom } from "./import.ts";
import { listTemplates, templateInfo } from "./templates.ts";
import { workspaceInfo, workspaceInfos } from "./workspaces.ts";


/** Someone in this workspace, picked from its members */
const MEMBER = personFrom("/workspaces/{WORKSPACE}/members", "members", "{name} · {role}");

const membersTable: CommandOutput = {
  kind: "table",
  rows: "members",
  columns: [
    { header: "EMAIL", value: "{email}" },
    { header: "ROLE", value: "{role}" },
    { header: "ACCOUNT", value: "{status}" },
    { header: "LAST ACTIVE", value: "{lastActiveAt|datetime|dash}" },
    { header: "NAME", value: "{name}" },
  ],
};

const editFlags = [
  { name: "name", type: "string", to: "body.name", value: "NAME", description: "Name people see" },
  { name: "description", type: "string", to: "body.description", value: "TEXT", description: "What it is for" },
  { name: "category", type: "string", to: "body.category", value: "CATEGORY", description: "Category it is listed under (fontego categories); empty for none" },
  { name: "icon", type: "string", to: "body.icon", value: "ICON", description: "Its icon, one of fontego workspace icons; none for no icon" },
  { name: "tags", type: "string", to: "body.tags", value: "TAGS", description: "Its tags, split by commas: the whole list, in order (empty for none)" },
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
        flags: [
          { name: "category", type: "string", to: "query.category", value: "CATEGORY", description: "Only this category" },
          { name: "tag", type: "string", to: "query.tag", value: "TAG", description: "Only those with this tag (split by commas: with all of them)" },
        ],
        output: {
          kind: "table",
          rows: "workspaces",
          columns: [
            { header: "WORKSPACE", value: "{slug}" },
            { header: "ROLE", value: "{role}{personRole|if: (your own: }{personRole}{personRole|if:)}" },
            { header: "CATEGORY", value: "{category|dash}" },
            { header: "NAME", value: "{name}" },
            { header: "TAGS", value: "{tags|join}", optional: true },
          ],
          empty: "(no workspaces for you yet)",
        },
      },
    },
    answers: answer<WorkspacesResponse>(),
    handler: async ({ ctx, me, query }) => {
      const tags = query.tag ?? [];
      const rows = ctx.workspaces.visibleTo(me).filter((w) => (!query.category || w.category === query.category) && hasTags(w, tags));
      return { workspaces: await workspaceInfos(ctx, rows.map((row) => ({ row, role: row.role, person: row.person }))) };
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
        summary: "Create a workspace, empty, from a template or from a Git repository; you become its admin",
        group: "Workspaces",
        admin: true,
        args: [{ name: "WORKSPACE", to: "body.slug", description: "Its id: lowercase letters, digits and dashes" }],
        flags: [
          ...editFlags,
          { name: "template", type: "string", to: "body.template", value: "NAME", description: "Start from a template (fontego workspace templates)" },
          { name: "git", type: "string", to: "body.git", value: "URL", description: "Import a Git repository this server can reach (https), with its history" },
          { name: "branch", type: "string", to: "body.branch", value: "BRANCH", description: "With --git: the branch to import (default: the repository's own)" },
          { name: "no-history", type: "boolean", to: "body.history", set: false, description: "With --git: only its last version, as one commit" },
        ],
        output: {
          kind: "record",
          lines: [
            "Workspace {slug} created; you are its admin.",
            "{imported.summary}",
            "{imported.skipped.0.path|if:See what was left out, and why, with --json.}",
          ],
        },
      },
    },
    handler: async ({ ctx, me, body, req, server, agent, client }) => {
      if (body.git) {
        const problem = gitUrlProblem(body.git);
        if (problem) throw badRequest("invalid_url", `${redactUrl(body.git)}: ${problem}.`, "A repository on the server's own disk can be imported there: fontego-server workspace create SLUG --git PATH.");
      }
      // Cloning and checking a history can take longer than a request usually may.
      if (body.git || body.template) server?.timeout?.(req, 0);
      let source = sourceFrom({ template: body.template, git: body.git && canonicalGitUrl(body.git), branch: body.branch, history: body.history });
      if (source.kind === "git") source = { ...source, outside: true };
      // The server may sit next to other services: through the API, a repository on the public internet only.
      if (source.kind === "git" && !ctx.config.importPrivateNetworks) source = { ...source, pin: await publicHost(source.url) };
      const { row, imported } = await createWorkspace(ctx, body.slug, body, source, { user: me.user, by: me.credential, client, agent });
      return { ...(await workspaceInfo(ctx, row, "admin")), imported };
    },
  }),

  operation({
    method: "GET",
    path: "/templates",
    summary: "The templates a new workspace can start from, with what each brings besides its files (its icon, tags and folder lines)",
    access: "serverAdmin",
    cli: {
      command: {
        name: "workspace templates",
        summary: "The templates a new workspace can start from",
        group: "Workspaces",
        admin: true,
        output: {
          kind: "table",
          rows: "templates",
          columns: [
            { header: "TEMPLATE", value: "{name}" },
            { header: "FROM", value: "{from}" },
            { header: "ICON", value: "{icon}", optional: true },
            { header: "TAGS", value: "{tags|join}", optional: true },
            { header: "DESCRIPTION", value: "{description|dash}" },
            { header: "PROBLEM", value: "{problem}", optional: true },
          ],
          empty: "(no templates on this server)",
        },
      },
    },
    answers: answer<TemplatesResponse>(),
    handler: ({ ctx }) => ({ templates: listTemplates(ctx.config).map(templateInfo) }),
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}",
    summary: "A workspace: description, category, icon, tags, your role, its last change, the files agents read before working in it, and what goes in each top-level folder",
    access: { workspace: "reader" },
    cli: {
      command: {
        name: "workspace info",
        aliases: ["info"],
        summary: "A workspace: description, category, your role, its last change and its top-level folders",
        group: "Explore",
        args: [WORKSPACE],
        output: {
          kind: "record",
          lines: [
            "{name} ({slug})",
            "{description}",
            "category: {category|dash} · role: {role}{personRole|if: (your own: }{personRole}{personRole|if:)} · head: {head|short|dash}",
            "icon: {icon|dash} · tags: {tags|join|dash}",
            "last change: {updatedAt|datetime} by {updatedBy}",
            "instructions for agents: {instructions|join|dash}",
          ],
          list: { title: "Top-level folders:", rows: "folders", line: "{path}/{exists|map:false= (gone)}  {description}" },
        },
      },
    },
    answers: answer<WorkspaceDetails>(),
    handler: async ({ ctx, workspace }) => {
      const info = await workspaceInfo(ctx, workspace.row, workspace.role, workspace.person);
      return { ...info, folders: await ctx.folders.list(workspace.row, info.head) };
    },
  }),

  operation({
    method: "PATCH",
    path: "/workspaces/{workspace}",
    summary: "Change a workspace's name, description, category, icon, tags or instructions for agents",
    access: { workspace: "admin" },
    body: UpdateWorkspaceBody,
    cli: {
      command: {
        name: "workspace edit",
        summary: "Change a workspace's name, description, category, icon, tags or instructions for agents",
        group: "Workspaces",
        args: [WORKSPACE],
        flags: [
          ...editFlags,
          {
            name: "instructions",
            type: "string",
            to: "body.instructions",
            value: "PATHS",
            description: "Files every agent reads before working in it, split by commas: the whole list, in order (empty for none). Each becomes protected",
          },
        ],
        output: { kind: "message", text: "Updated {slug}." },
      },
    },
    handler: ({ ctx, workspace, body }) => {
      // A category from before the instance's list stays until someone changes it: only a new one is checked.
      const changed = body.category !== undefined && body.category.trim() !== workspace.row.category;
      ctx.workspaces.update(workspace.row.slug, {
        ...body,
        category: changed ? checkCategory(ctx.settings, body.category!) : undefined,
        icon: body.icon === undefined ? undefined : checkIcon(body.icon),
      });
      workspacesChanged(ctx, workspace.row.slug);
      return workspaceInfo(ctx, ctx.workspaces.get(workspace.row.slug)!, workspace.role);
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/members",
    summary: "Who is in a workspace, with which role, whether they can sign in yet, and when they last used Fontego",
    access: { workspace: "reader" },
    cli: {
      command: {
        name: "members",
        summary: "Who is in a workspace, with which role, and when they last came",
        group: "Explore",
        args: [WORKSPACE],
        output: membersTable,
      },
    },
    answers: answer<MembersResponse>(),
    handler: ({ ctx, workspace }) => ({ members: ctx.people.members(workspace.row.id) }),
  }),

  operation({
    method: "PUT",
    path: "/workspaces/{workspace}/members/{person}",
    summary: "Give someone with an account a role in a workspace",
    access: { workspace: "admin" },
    body: SetMemberBody,
    cli: {
      command: {
        name: "members set",
        summary: "Give someone with an account a role in a workspace",
        group: "Workspaces",
        args: [WORKSPACE, PERSON, { name: "ROLE", to: "body.role", description: "What they can do there", choices: { values: [...ROLES] } }],
        output: membersTable,
      },
    },
    answers: answer<MembersResponse>(),
    handler: ({ ctx, me, workspace, params, body }) => {
      // Among the accounts the caller sees: a disabled one only for a server admin, so no one else can tell it exists
      const user = ctx.people.find(me, params.person);
      if (!user) throw notFound(`No user ${params.person}.`, "Only people with an account can join; a server admin creates accounts.");
      ctx.workspaces.setMember(workspace.row.id, user.id, body.role);
      workspacesChanged(ctx, workspace.row.slug, [user.id]);
      return { members: ctx.people.members(workspace.row.id) };
    },
  }),

  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/members/{person}",
    summary: "Take someone out of a workspace",
    access: { workspace: "admin" },
    cli: {
      command: {
        name: "members remove",
        summary: "Take someone out of a workspace",
        group: "Workspaces",
        args: [WORKSPACE, MEMBER],
        output: { kind: "message", text: "{$EMAIL} is no longer in {$WORKSPACE}." },
      },
    },
    handler: ({ ctx, workspace, params }) => {
      const user = ctx.users.find(params.person);
      if (!user) throw notFound(`No user ${params.person}.`, "`fontego members WORKSPACE` lists who is in it.");
      // Only someone who was in it hears about it: anyone else would learn the workspace's name
      if (ctx.workspaces.removeMember(workspace.row.id, user.id)) workspacesChanged(ctx, workspace.row.slug, [user.id]);
      return { ok: true };
    },
  }),
];
