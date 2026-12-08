// What only server admins see and do, beyond inviting people (accounts/) and mail (mail/): everyone's sessions,
// tokens and connected apps, every workspace, the activity, and the weightier changes to someone's account. The web app's admin pages
// call these same operations, and each has its fontego admin command.

import {
  AuditQuery,
  ByUserQuery,
  ConfirmBody,
  DeleteWorkspaceBody,
  type AdminApp,
  type AdminSession,
  type AdminToken,
  type AdminWorkspace,
  type CommandOutput,
  type DisconnectedApp,
  type PersonRef,
  type RevokedToken,
} from "@fontego/core";
import { invitationOutput, USER } from "../accounts/operations.ts";
import { tokenArg, tokenColumns } from "../accounts/token-operations.ts";
import type { Context } from "../context.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import { answer, operation } from "../http/operation.ts";
import { ANY_WORKSPACE } from "../http/args.ts";
import { everyWorkspaceChanged, peopleChanged, workspacesChanged } from "../live/live.ts";
import { appArg, appColumns } from "../oauth/operations.ts";
import { sessionArg, sessionColumns } from "../sessions/operations.ts";
import { RepoBusyError } from "../storage/types.ts";
import { workspaceInfo, workspaceInfos, type WorkspaceRow } from "../workspaces/workspaces.ts";

const USER_FLAG = { name: "user", type: "string", to: "query.user", value: "EMAIL", description: "Only this person's (their email or id)" } as const;
const GROUP = "Server admin";

/** The person a ?user= filter names, by email or id; 404 if nobody here is. */
function userFilter(ctx: Context, ref: string | undefined): number | undefined {
  if (!ref) return undefined;
  const u = ctx.users.find(ref);
  if (!u) throw notFound(`No user ${ref}.`, "List them with `fontego admin users`.");
  return u.id;
}

/** Any workspace, archived or not; 404 if there is none. */
function anyWorkspace(ctx: Context, slug: string): WorkspaceRow {
  const row = ctx.workspaces.get(slug);
  if (!row) throw notFound(`No workspace "${slug}".`, "List them with `fontego admin workspaces`.");
  return row;
}


const limitOf = (raw: string | undefined, fallback: number) => Math.min(Math.max(Number(raw ?? fallback) || fallback, 1), 1000);

/** Who each id is, read once for a whole list instead of once per row */
function peopleById(ctx: Context): (id: number) => PersonRef {
  const byId = new Map(ctx.users.list().map((u) => [u.id, { email: u.email, name: u.name }]));
  return (id) => byId.get(id) ?? { email: "(removed)", name: "" };
}

const sessionsTable: CommandOutput = {
  kind: "table",
  rows: "sessions",
  columns: [sessionColumns[0]!, { header: "PERSON", value: "{user.email}" }, ...sessionColumns.slice(1)],
  empty: "(no open sessions)",
};

export const adminOperations = [
  // --- people ---

  operation({
    method: "DELETE",
    path: "/admin/users/{person}",
    summary: "Delete an account at once, with its sessions, tokens and memberships; what it wrote stays in the history",
    access: "serverAdmin",
    body: ConfirmBody,
    cli: {
      command: {
        name: "admin users remove",
        summary: "Delete an account at once (its history stays); needs --yes",
        group: GROUP,
        admin: true,
        args: [USER],
        flags: [{ name: "yes", type: "boolean", to: "body.confirm", description: "Yes, delete it: this can't be undone" }],
        output: { kind: "message", text: "{removed} no longer has an account here." },
      },
    },
    handler: ({ ctx, me, params }) => {
      const removed = ctx.accounts.remove(params.person, me);
      peopleChanged(ctx);
      return removed;
    },
  }),

  operation({
    method: "PUT",
    path: "/admin/users/{person}/admin",
    summary: "Make someone a server admin",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin users grant-admin",
        summary: "Make someone a server admin",
        group: GROUP,
        admin: true,
        args: [USER],
        output: { kind: "message", text: "{email} is a server admin." },
      },
    },
    handler: ({ ctx, params }) => {
      const user = ctx.accounts.setAdmin(params.person, true);
      everyWorkspaceChanged(ctx, user.id);
      peopleChanged(ctx);
      return user;
    },
  }),

  operation({
    method: "DELETE",
    path: "/admin/users/{person}/admin",
    summary: "Stop someone being a server admin; the server always keeps one",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin users revoke-admin",
        summary: "Stop someone being a server admin",
        group: GROUP,
        admin: true,
        args: [USER],
        output: { kind: "message", text: "{email} is no longer a server admin." },
      },
    },
    handler: ({ ctx, params }) => {
      const user = ctx.accounts.setAdmin(params.person, false);
      everyWorkspaceChanged(ctx, user.id);
      peopleChanged(ctx);
      return user;
    },
  }),

  operation({
    method: "POST",
    path: "/admin/users/{person}/password-reset",
    summary: "Send someone a link to set a new password (or get it to pass on, without mail)",
    access: "serverAdmin",
    status: 201,
    cli: {
      command: {
        name: "admin users reset-password",
        summary: "Send someone a link to set a new password",
        group: GROUP,
        admin: true,
        args: [USER],
        output: invitationOutput,
      },
    },
    handler: ({ ctx, me, params }) => ctx.accounts.sendReset(params.person, me),
  }),

  // --- sessions and tokens ---

  operation({
    method: "GET",
    path: "/admin/sessions",
    summary: "Open sessions (browsers and CLIs) of everyone, or of one person",
    access: "serverAdmin",
    query: ByUserQuery,
    cli: {
      command: {
        name: "admin sessions",
        summary: "Open sessions of everyone (browsers and CLIs)",
        group: GROUP,
        admin: true,
        flags: [USER_FLAG],
        output: sessionsTable,
      },
    },
    handler: ({ ctx, me, query }): { sessions: AdminSession[] } => {
      const sessions = ctx.sessions.list({ userId: userFilter(ctx, query.user) });
      const person = peopleById(ctx);
      return { sessions: sessions.map((s) => ({ ...ctx.sessions.info(s, me.credential), user: person(s.user_id) })) };
    },
  }),

  operation({
    method: "DELETE",
    path: "/admin/sessions/{id}",
    summary: "Close someone's session at once",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin sessions close",
        summary: "Close someone's session at once",
        group: GROUP,
        admin: true,
        args: [sessionArg("/admin/sessions", "{user.email} · {kind} · {label}")],
        output: { kind: "message", text: "Session {$ID} closed." },
      },
    },
    handler: ({ ctx, params }) => {
      const s = ctx.sessions.get(Number(params.id));
      if (!s || !ctx.sessions.isActive(s)) throw notFound(`No open session ${params.id}.`, "List them with `fontego admin sessions`.");
      ctx.sessions.revoke(s.id, "closed by a server admin");
      return { ok: true };
    },
  }),

  operation({
    method: "GET",
    path: "/admin/tokens",
    summary: "Tokens that still work, of everyone or of one person: each with what it reaches, when it ends, and who made it if a server admin did",
    access: "serverAdmin",
    query: ByUserQuery,
    cli: {
      command: {
        name: "admin tokens",
        summary: "Tokens that still work, of everyone: what each reaches and when it ends",
        group: GROUP,
        admin: true,
        flags: [USER_FLAG],
        output: { kind: "table", rows: "tokens", columns: [{ header: "PERSON", value: "{user.email}" }, ...tokenColumns], empty: "(no tokens)" },
      },
    },
    answers: answer<{ tokens: AdminToken[] }>(),
    handler: ({ ctx, query }) => ({ tokens: ctx.tokens.list(userFilter(ctx, query.user)) }),
  }),

  operation({
    method: "DELETE",
    path: "/admin/tokens/{id}",
    summary: "Revoke anyone's token: it stops working at once",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin tokens revoke",
        summary: "Revoke anyone's token: it stops working at once",
        group: GROUP,
        admin: true,
        args: [tokenArg("/admin/tokens", "{user.email} · {name}, ends {expiresAt|date}")],
        output: { kind: "message", text: "Token {revoked} revoked: it no longer works." },
      },
    },
    answers: answer<RevokedToken>(),
    handler: ({ ctx, params, logAs }) => {
      const id = ctx.tokens.revoke(params.id);
      logAs.target = `token ${id}`;
      return { revoked: id };
    },
  }),

  operation({
    method: "GET",
    path: "/admin/apps",
    summary: "Connected apps that still work (MCP clients people let in through OAuth), of everyone or of one person: what each reaches and when it ends",
    access: "serverAdmin",
    query: ByUserQuery,
    cli: {
      command: {
        name: "admin apps",
        summary: "Connected apps of everyone (claude.ai, Claude Desktop...): what each reaches and when it ends",
        group: GROUP,
        admin: true,
        flags: [USER_FLAG],
        output: { kind: "table", rows: "apps", columns: [{ header: "PERSON", value: "{user.email}" }, ...appColumns], empty: "(no connected apps)" },
      },
    },
    answers: answer<{ apps: AdminApp[] }>(),
    handler: ({ ctx, query }) => ({ apps: ctx.apps.list(userFilter(ctx, query.user)) }),
  }),

  operation({
    method: "DELETE",
    path: "/admin/apps/{id}",
    summary: "Disconnect anyone's connected app: its tokens stop working at once",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin apps disconnect",
        summary: "Disconnect anyone's connected app: it can't reach anything from then on",
        group: GROUP,
        admin: true,
        args: [appArg("/admin/apps", "{user.email} · {name} from {host}")],
        output: { kind: "message", text: "App {disconnected} disconnected: it can't reach anything now." },
      },
    },
    answers: answer<DisconnectedApp>(),
    handler: ({ ctx, params, logAs }) => {
      const id = ctx.apps.disconnect(params.id, "disconnected by a server admin");
      logAs.target = `app ${id}`;
      return { disconnected: id };
    },
  }),

  // --- workspaces and activity ---

  operation({
    method: "GET",
    path: "/admin/workspaces",
    summary: "Every workspace, also those you're not a member of and the archived ones, with how many members each has",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin workspaces",
        summary: "Every workspace, with its members and last change",
        group: GROUP,
        admin: true,
        output: {
          kind: "table",
          rows: "workspaces",
          columns: [
            { header: "WORKSPACE", value: "{slug}" },
            { header: "MEMBERS", value: "{members}" },
            { header: "CATEGORY", value: "{category|dash}" },
            { header: "LAST CHANGE", value: "{updatedAt|datetime|dash}" },
            { header: "ARCHIVED", value: "{archivedAt|date|dash}" },
            { header: "NAME", value: "{name}" },
          ],
          empty: "(no workspaces yet)",
        },
      },
    },
    handler: async ({ ctx }): Promise<{ workspaces: AdminWorkspace[] }> => {
      const all = ctx.workspaces.listAll();
      const infos = await workspaceInfos(ctx, all.map((row) => ({ row, role: "admin" as const })));
      return { workspaces: infos.map((info, i) => ({ ...info, members: ctx.workspaces.members(all[i]!.id).length })) };
    },
  }),

  operation({
    method: "PUT",
    path: "/admin/workspaces/{workspace}/archived",
    summary: "Archive a workspace: it leaves everyone's lists and can be read, not changed, until it is brought back",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin workspaces archive",
        summary: "Archive a workspace: hidden and read-only, until brought back",
        group: GROUP,
        admin: true,
        args: [ANY_WORKSPACE],
        output: { kind: "message", text: "Workspace {slug} archived: hidden from lists and read-only. Bring it back with fontego admin workspaces unarchive {slug}." },
      },
    },
    handler: async ({ ctx, params }) => {
      const row = anyWorkspace(ctx, params.workspace);
      if (!row.archived) {
        ctx.workspaces.setArchived(row.id, true);
        workspacesChanged(ctx, row.slug);
      }
      return workspaceInfo(ctx, ctx.workspaces.get(row.slug)!, "admin");
    },
  }),

  operation({
    method: "DELETE",
    path: "/admin/workspaces/{workspace}/archived",
    summary: "Bring an archived workspace back, as it was",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin workspaces unarchive",
        summary: "Bring an archived workspace back",
        group: GROUP,
        admin: true,
        args: [ANY_WORKSPACE],
        output: { kind: "message", text: "Workspace {slug} is back." },
      },
    },
    mcp: { destructive: false },
    handler: async ({ ctx, params }) => {
      const row = anyWorkspace(ctx, params.workspace);
      if (row.archived) {
        ctx.workspaces.setArchived(row.id, false);
        workspacesChanged(ctx, row.slug);
      }
      return workspaceInfo(ctx, ctx.workspaces.get(row.slug)!, "admin");
    },
  }),

  operation({
    method: "DELETE",
    path: "/admin/workspaces/{workspace}",
    summary:
      "Delete an archived workspace for good: its files, its history and its members; or what a creation that was interrupted left. Its id, typed again, confirms it",
    access: "serverAdmin",
    body: DeleteWorkspaceBody,
    cli: {
      command: {
        name: "admin workspaces delete",
        summary: "Delete an archived workspace for good, files and history, or an interrupted creation",
        group: GROUP,
        admin: true,
        args: [ANY_WORKSPACE],
        flags: [{ name: "confirm", type: "string", to: "body.confirm", value: "WORKSPACE", description: "Its id again: this can't be undone" }],
        output: { kind: "message", text: "Workspace {deleted} deleted for good." },
      },
    },
    handler: async ({ ctx, params, body }) => {
      // A creation that didn't finish isn't a workspace yet: nobody sees it, and there is nothing in it to keep.
      const found = ctx.workspaces.find(params.workspace);
      const row = found?.creating ? found : anyWorkspace(ctx, params.workspace);
      if (row.creating && ctx.workspaces.running(row)) {
        throw new ApiError(409, "creating", `Workspace "${row.slug}" is being created right now.`, "Wait for that creation to finish; if it fails, nothing of it stays.");
      }
      if (!row.creating && !row.archived) {
        throw new ApiError(409, "not_archived", `Workspace "${row.slug}" is not archived.`, `Only archived workspaces can be deleted: \`fontego admin workspaces archive ${row.slug}\` first.`);
      }
      if (body.confirm !== row.slug) {
        throw badRequest("confirm", `Deleting "${row.slug}" can't be undone: type its id to confirm.`, `fontego admin workspaces delete ${row.slug} --confirm ${row.slug}`);
      }
      if (ctx.removals.rewriting(row.slug)) {
        throw new ApiError(409, "history_rewriting", `The history of "${row.slug}" is being rewritten right now.`, `Wait for it to end (fontego admin history removals ${row.slug}) and delete it again.`);
      }
      // Who saw it, to tell them it went
      const readers = row.creating ? null : ctx.workspaces.readerIds(row.slug);
      // After any write still in flight; the repository goes first, so a failure leaves the workspace archived (or the
      // creation interrupted), to try again, rather than a name taken by a folder nobody can reach.
      await ctx.queue.run(row.slug, async () => {
        try {
          await ctx.repos.remove(row.slug);
        } catch (e) {
          // Another process packs it (fontego-server repack); one this server runs stops by itself
          if (e instanceof RepoBusyError) throw new ApiError(409, "repository_busy", e.message, "Wait for that pack to end (minutes, for a large repository) and delete it again.");
          throw e;
        }
        if (row.creating) {
          ctx.audit.forgetCreation(row.slug, row.created_at);
          ctx.workspaces.release(row);
        } else {
          ctx.workspaces.remove(row.id);
          ctx.preferences.forgetWorkspace(row.slug);
        }
      });
      // The copies kept to undo a removal from its history go with it
      if (!row.creating) await ctx.removals.forgetWorkspace(row.id);
      if (readers) workspacesChanged(ctx, row.slug, readers);
      return { deleted: row.slug };
    },
  }),

  operation({
    method: "GET",
    path: "/admin/audit",
    summary: "The access log, newest first: who called what, how they signed in, from which agent, and what it acted on when the route doesn't say (a token made or revoked)",
    access: "serverAdmin",
    query: AuditQuery,
    cli: {
      command: {
        name: "admin audit",
        summary: "Who did what: the access log, newest first",
        group: GROUP,
        admin: true,
        flags: [
          USER_FLAG,
          { name: "workspace", type: "string", to: "query.workspace", value: "WORKSPACE", description: "Only in this workspace" },
          { name: "since", type: "string", to: "query.since", value: "DATE", description: "From this moment on (2026-11-17, or with the time)" },
          { name: "limit", type: "number", to: "query.limit", value: "N", default: 50, description: "How many (default 50)" },
        ],
        output: {
          kind: "table",
          rows: "entries",
          columns: [
            { header: "WHEN", value: "{at|datetime}" },
            { header: "WHO", value: "{user|dash}" },
            { header: "HOW", value: "{credential|dash}{agent|if: · }{agent}{client|map:mcp= · MCP}" },
            { header: "CALL", value: "{method} {route}" },
            { header: "WORKSPACE", value: "{workspace|dash}" },
            { header: "ON", value: "{target}", optional: true },
            { header: "STATUS", value: "{status}" },
          ],
          empty: "(nothing yet)",
        },
      },
    },
    handler: ({ ctx, query }) => ({
      entries: ctx.audit.accesses({ userId: userFilter(ctx, query.user), workspace: query.workspace, since: query.since, limit: limitOf(query.limit, 100) }),
    }),
  }),

  operation({
    method: "GET",
    path: "/admin/audit/changes",
    summary: "The change log, newest first: who wrote each commit, how they had signed in, from which agent",
    access: "serverAdmin",
    query: AuditQuery,
    cli: {
      command: {
        name: "admin audit changes",
        summary: "Who wrote each commit, newest first",
        group: GROUP,
        admin: true,
        flags: [
          USER_FLAG,
          { name: "workspace", type: "string", to: "query.workspace", value: "WORKSPACE", description: "Only in this workspace" },
          { name: "limit", type: "number", to: "query.limit", value: "N", default: 50, description: "How many (default 50)" },
        ],
        output: {
          kind: "table",
          rows: "changes",
          columns: [
            { header: "WHEN", value: "{at|datetime}" },
            { header: "WORKSPACE", value: "{workspace}" },
            { header: "COMMIT", value: "{commit|short}" },
            { header: "WHO", value: "{user|dash}" },
            { header: "HOW", value: "{credential|dash}{agent|if: · }{agent}" },
            { header: "FILES", value: "{files}" },
          ],
          empty: "(no changes yet)",
        },
      },
    },
    handler: ({ ctx, query }) => ({
      changes: ctx.audit.changes({ userId: userFilter(ctx, query.user), workspace: query.workspace, limit: limitOf(query.limit, 100) }),
    }),
  }),
];
