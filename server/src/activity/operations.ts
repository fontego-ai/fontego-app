// The activity: the changes of every workspace someone can read, newest first, a page at a time. It is one query on
// the commit index (history.ts), never a walk through each workspace's history.

import { ActivityQuery, type ActivityResponse } from "@fontego/core";
import type { Context } from "../context.ts";
import { badRequest, notFound } from "../errors.ts";
import { answer, operation } from "../http/operation.ts";
import { isOn } from "../http/query.ts";
import { recoverChanges } from "../files/write.ts";
import { workspaceAccess } from "../http/router.ts";
import type { Principal } from "../identity.ts";
import type { WorkspaceRow } from "../workspaces/workspaces.ts";
import { FILE_LINES, markRejected, WHO, whoMade } from "./changes.ts";
import { commitOf, decodeCursor, encodeCursor, writerOfRow, type PersonFilter } from "./history.ts";

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 200;

function pageSize(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw badRequest("invalid_query", `limit is a number from 1 to ${MAX_LIMIT}.`, `Leave it out for ${DEFAULT_LIMIT}.`);
  return Math.min(Number(raw), MAX_LIMIT);
}

/**
 * An account by its id (only digits) or its email, among those the caller sees or who made a change in the workspaces
 * read (People.writer: nobody else, so the filter can't tell anyone it exists); an email with no such account is that
 * author as is.
 */
function personFilter(ctx: Context, me: Principal, raw: string, workspaces: WorkspaceRow[]): PersonFilter {
  const text = raw.trim();
  const u = ctx.people.writer(me, text, workspaces.map((w) => w.id));
  if (u) return { userId: u.id, email: u.email };
  if (/^\d+$/.test(text)) throw notFound(`No one with the id ${text} here.`, "Name the person by their email, or by an id from `fontego people`.");
  if (!text.includes("@")) throw badRequest("invalid_query", `person "${text}" is neither an email nor an account's id.`, "For example --person ana@example.org.");
  return { userId: null, email: text };
}

/** The workspaces to read: the one named (the same 404 as any of its routes, archived or not), or every one they can read. */
function scope(ctx: Context, me: Principal, workspace: string | undefined, archived: boolean): WorkspaceRow[] {
  if (workspace) return [workspaceAccess(ctx, me, workspace, "reader").row];
  return ctx.workspaces.readableBy(me, archived);
}

export const activityOperations = [
  operation({
    method: "GET",
    path: "/activity",
    summary: "Changes in every workspace you can read, newest first, a page at a time (cursor=next for older ones)",
    access: "user",
    query: ActivityQuery,
    cli: {
      command: {
        name: "activity",
        summary: "Changes in every workspace you can read, newest first",
        group: "Explore",
        flags: [
          { name: "workspace", short: "w", type: "string", to: "query.workspace", value: "WORKSPACE", description: "Only this workspace (an archived one too)" },
          { name: "person", type: "string", to: "query.person", value: "EMAIL", description: "Only changes by this person: an email, or an account's id" },
          { name: "people", type: "boolean", to: "query.kind", set: "people", description: "Only changes people made themselves, not through an agent" },
          { name: "agents", type: "boolean", to: "query.kind", set: "agents", description: "Only changes made by agents" },
          { name: "archived", type: "boolean", to: "query.archived", description: "Archived workspaces too" },
          { name: "files", type: "boolean", to: "query.files", description: "The files of each change" },
          { name: "limit", type: "number", to: "query.limit", value: "N", description: `How many changes (default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT})` },
          { name: "cursor", type: "string", to: "query.cursor", value: "CURSOR", description: "Older changes: the cursor the page before printed" },
        ],
        output: {
          kind: "table",
          rows: "commits",
          columns: [
            { header: "COMMIT", value: "{commit|short}" },
            { header: "DATE", value: "{date|datetime}" },
            { header: "WORKSPACE", value: "{workspace}" },
            { header: "WHO", value: WHO },
            { header: "AGENT", value: "{by.agent}", optional: true },
            { header: "MESSAGE", value: "{message|firstLine}" },
          ],
          details: FILE_LINES,
          footer: [
            "{next|if:Older changes: the same command with --cursor }{next}",
            "{indexing|if:The server is still reading the history of some workspaces: their changes may be missing for now.}",
          ],
          empty: "(no changes)",
        },
      },
    },
    answers: answer<ActivityResponse>(),
    handler: ({ ctx, me, query }) => {
      const limit = pageSize(query.limit);
      const cursor = query.cursor ? decodeCursor(query.cursor) : null;
      if (query.cursor && !cursor) {
        throw badRequest("invalid_cursor", "That cursor doesn't come from this API.", "Use the next of the answer before, or leave it out for the newest changes.");
      }
      const workspaces = scope(ctx, me, query.workspace, isOn(query.archived));
      const person = query.person ? personFilter(ctx, me, query.person, workspaces) : undefined;
      const rows = ctx.history.page({ workspaceIds: workspaces.map((w) => w.id), person, kind: query.kind, limit, cursor });
      ctx.history.retryNowAndThen((slug) => recoverChanges(ctx, slug));

      const page = rows.slice(0, limit);
      const files = isOn(query.files);
      const byId = new Map(workspaces.map((w) => [w.id, w]));
      const hidden = new Map<number, (path: string, mode?: string) => boolean>();
      const hiddenIn = (w: WorkspaceRow) => hidden.get(w.id) ?? hidden.set(w.id, ctx.pathRules.hidden(w)).get(w.id)!;
      const by = whoMade(ctx.db, page.map((r) => ({ writer: writerOfRow(r), authorEmail: r.author_email })));
      const commits = page.map((r, i) => {
        const w = byId.get(r.workspace_id)!;
        const c = commitOf(r, files);
        return { ...c, workspace: w.slug, by: by[i]!, ...(c.files ? { files: markRejected(c.files, hiddenIn(w)) } : {}) };
      });
      const last = page[page.length - 1];
      const slugs = new Set(workspaces.map((w) => w.slug));
      const indexing = ctx.history.pending().filter((s) => slugs.has(s));
      return { commits, next: rows.length > limit && last ? encodeCursor({ at: last.at, id: last.id }) : null, ...(indexing.length ? { indexing } : {}) };
    },
  }),
];
