// The files of a workspace: reading them (tree, files, history, search), keeping a copy in step (sync, events) and
// writing them (change sets).

import {
  ChangeSetBody,
  FILES_PER_CHANGE,
  FileQuery,
  HistoryQuery,
  looksLikeText,
  normalizePath,
  normalizePrefix,
  PathError,
  SearchQuery,
  SyncQuery,
  TreeQuery,
  type ChangeSetResult,
  type Commit,
  type HistoryResponse,
  type LastChange,
  type SearchResponse,
  type SyncResponse,
  type TreeResponse,
} from "@fontego/core";
import { byOf, FILE_LINES, lastChangeOf, present, WHO } from "../activity/changes.ts";
import type { Context } from "../context.ts";
import { badRequest, notFound } from "../errors.ts";
import { reply } from "../http/respond.ts";
import { answer, operation } from "../http/operation.ts";
import { WORKSPACE } from "../http/args.ts";
import { isOn } from "../http/query.ts";
import { decodeHistoryCursor, encodeHistoryCursor } from "./history-cursor.ts";
import { lineSlice, parseLines } from "./lines.ts";
import { writeChanges } from "./write.ts";

const SYNC_COMMANDS = ["clone", "link", "sync", "watch"];

/** How many lines (or files) a search gives: by default, and at most */
const SEARCH_LIMIT = { default: 100, max: 1000 } as const;

function asPath(raw: string): string {
  try {
    return normalizePath(raw);
  } catch (e) {
    if (e instanceof PathError) throw badRequest(e.code, e.message, e.hint);
    throw e;
  }
}

function asPrefix(raw: string | undefined): string {
  try {
    return normalizePrefix(raw);
  } catch (e) {
    if (e instanceof PathError) throw badRequest(e.code, e.message, e.hint);
    throw e;
  }
}

function limit(raw: string | undefined, fallback: number, max: number): number {
  return Math.min(Math.max(Number(raw ?? fallback) || fallback, 1), max);
}

/** How many commits a page of history gives: by default, and at most */
const HISTORY_LIMIT = { default: 50, max: 500 } as const;

/**
 * Where a page of history starts, from the cursor of the page before (history-cursor.ts): its revision, which still
 * has to be in the workspace, and how many commits to leave out. The cursor carries the revision and the path, so
 * neither may say otherwise.
 */
async function historyPlace(ctx: Context, slug: string, raw: string, rev: string | undefined, path: string): Promise<{ rev: string; skip: number }> {
  const again = "Use the next of the answer before, or leave the cursor out for the newest commits.";
  const c = decodeHistoryCursor(raw);
  if (!c) throw badRequest("invalid_cursor", "That cursor doesn't come from this API.", again);
  if (rev !== undefined && rev !== "") {
    throw badRequest("invalid_query", "Give rev or cursor, not both: a cursor keeps the revision of its first page.", "Leave rev out when you pass a cursor.");
  }
  if (c.path !== path) {
    const of = (p: string) => (p ? p.replace(/\/$/, "") : "the whole workspace");
    throw badRequest("invalid_cursor", `That cursor is for the history of ${of(c.path)}, not of ${of(path)}.`, again);
  }
  const at = await revisionNow(ctx, slug, c.rev);
  // Pages counted from a commit a removal rewrote don't count the same any more
  if (at?.removals.length) {
    throw badRequest("history_rewritten", `Paths were taken out of the history of "${slug}" since that cursor's first page, so its pages count differently now.`, "Leave the cursor out and start again from the newest commits.");
  }
  if (!at?.rev) throw badRequest("invalid_cursor", `The history that cursor reads isn't in "${slug}" any more.`, "Leave the cursor out for the newest commits.");
  return { rev: at.rev, skip: c.skip };
}

/** What a revision a client holds is now: one from before a removal from the history leads to the commit it became. */
function revisionNow(ctx: Context, slug: string, asked: string) {
  const row = ctx.workspaces.get(slug);
  return row ? ctx.removals.translate(ctx, row, asked) : Promise.resolve(null);
}

/** The revision asked for, or the head; 404 if it doesn't exist. */
async function revision(ctx: Context, slug: string, asked: string | undefined): Promise<string | null> {
  if (!asked) return ctx.repos.head(slug);
  const r = await revisionNow(ctx, slug, asked);
  if (!r) throw notFound(`Revision ${asked} doesn't exist in "${slug}".`);
  // Everything before it was taken out of the history: there was nothing then
  if (!r.rev) throw notFound(`Revision ${asked} of "${slug}" had only paths that were taken out of its history since.`);
  return r.rev;
}

export const fileOperations = [
  operation({
    method: "GET",
    path: "/workspaces/{workspace}/tree",
    summary: "The files and folders in a folder (recursive=1 for everything below it; last=1 with when each last changed)",
    access: { workspace: "reader" },
    query: TreeQuery,
    cli: {
      command: {
        name: "ls",
        summary: "List a folder",
        group: "Explore",
        args: [WORKSPACE, { name: "PATH", to: "query.path", optional: true, description: "Folder to list (default: the top)" }],
        flags: [
          { name: "recursive", short: "r", type: "boolean", to: "query.recursive", description: "Every file below the folder" },
          { name: "rev", type: "string", to: "query.rev", value: "REV", description: "As it was at this commit" },
          { name: "last", type: "boolean", to: "query.last", description: "When each one last changed, who changed it and why" },
        ],
        output: {
          kind: "table",
          rows: "entries",
          columns: [
            { header: "PATH", value: "{path}{type|map:tree=/}" },
            { header: "SIZE", value: "{size|bytes}" },
            { header: "DESCRIPTION", value: "{description}", optional: true },
            { header: "LAST CHANGE", value: "{last.date|datetime}", optional: true },
            { header: "BY", value: "{last.by.user.name|or:last.author.name|or:last.author.email}", optional: true },
            { header: "MESSAGE", value: "{last.subject}", optional: true },
          ],
          footer: ["{lastComplete|map:false=Some entries have no last change yet: the history is longer than one call reads. Ask again to read on.}"],
          empty: "(empty)",
        },
      },
    },
    answers: answer<TreeResponse>(),
    handler: async ({ ctx, workspace, query }) => {
      const slug = workspace.row.slug;
      const r = await revision(ctx, slug, query.rev);
      if (!r) return { rev: null, entries: [], ...(isOn(query.last) ? { last: null, lastComplete: true } : {}) };
      const prefix = asPrefix(query.path);
      const entries = await ctx.repos.tree(slug, r, prefix, isOn(query.recursive));
      // A listing that reaches the top says what goes in each top-level folder that has a line (workspaces/folders.ts).
      if (!prefix) {
        const said = ctx.folders.byPath(workspace.row);
        for (const e of entries) {
          const description = e.type === "tree" && !e.path.includes("/") ? said.get(e.path) : undefined;
          if (description) e.description = description;
        }
      }
      if (!isOn(query.last)) return { rev: r, entries };
      // One walk for the folder and all its entries; the head's is kept for the next call.
      const { of, complete } = await ctx.lastChanges.find(slug, r, [prefix, ...entries.map((e) => e.path)], { keep: !query.rev });
      const by = byOf(ctx.db, slug, [...new Set(of.values())]);
      const last = (path: string): LastChange | null => {
        const c = of.get(path);
        return c ? lastChangeOf(c, by.get(c.commit)!) : null;
      };
      return { rev: r, entries: entries.map((e) => ({ ...e, last: last(e.path) })), last: last(prefix), lastComplete: complete };
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/files/{+path}",
    summary: "A file's content (meta=1 for its hash, mode and size instead; download=1 to save it; lines=120-200 for only those lines of a text file)",
    access: { workspace: "reader" },
    query: FileQuery,
    cli: {
      command: {
        name: "cat",
        summary: "Print a file",
        group: "Explore",
        args: [WORKSPACE, { name: "PATH", to: "path.path", description: "The file, by its path in the workspace: notes/plan.md" }],
        flags: [
          { name: "rev", type: "string", to: "query.rev", value: "REV", description: "As it was at this commit" },
          { name: "lines", type: "string", to: "query.lines", value: "RANGE", description: "Only these lines of a text file: 120-200, 120- to the end, or 120" },
        ],
        output: { kind: "raw", meta: { hash: "x-blob-hash", mode: "x-file-mode", rev: "x-rev", lines: "x-lines", totalLines: "x-total-lines" } },
      },
    },
    handler: async ({ ctx, workspace, params, query }) => {
      const slug = workspace.row.slug;
      const path = asPath(params.path);
      const r = await revision(ctx, slug, query.rev);
      const entry = r ? await ctx.repos.entry(slug, r, path) : null;
      if (!r || !entry) throw notFound(`${path} doesn't exist in "${slug}".`);
      if (entry.type === "tree") throw badRequest("is_folder", `${path} is a folder.`, "List it with /tree?path=...");
      const bytes = await ctx.repos.readBlob(slug, entry.hash);
      if (isOn(query.meta)) return { path, hash: entry.hash, mode: entry.mode, size: bytes.length, rev: r, text: looksLikeText(bytes) };
      const text = looksLikeText(bytes);
      // Some lines of it: the hash is still the whole file's, the one an edit starts from.
      let part: ReturnType<typeof lineSlice> = null;
      if (query.lines !== undefined) {
        if (!text) throw badRequest("not_text", `${path} isn't text, so it has no lines.`, "Read it whole, without lines.");
        const range = parseLines(query.lines);
        if (range.end !== null && range.end < range.start) {
          throw badRequest("invalid_query", `lines ${query.lines}: the first line comes after the last.`, "Write them in order, as 120-200.");
        }
        part = lineSlice(bytes, range);
        if (!part) {
          const total = lineSlice(bytes, { start: 1, end: null })?.total ?? 0;
          throw badRequest(
            "lines_out_of_range",
            `${path} has ${total} line${total === 1 ? "" : "s"}, so lines ${query.lines} aren't there.`,
            total ? `Ask for lines between 1 and ${total}.` : "It's empty.",
          );
        }
      }
      return new Response(part ? part.bytes : bytes, {
        headers: {
          "content-type": text ? "text/plain; charset=utf-8" : "application/octet-stream",
          ...(part ? { "x-lines": `${part.first}-${part.last}`, "x-total-lines": String(part.total) } : {}),
          "x-blob-hash": entry.hash,
          "x-file-mode": entry.mode,
          "x-rev": r,
          "cache-control": "no-store",
          ...(isOn(query.download)
            ? { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.split("/").pop() ?? "file")}` }
            : {}),
        },
      });
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/history",
    summary: "Commits, newest first, of the workspace or of one path, with who made each (files=1: and their files), a page at a time (cursor=next for older ones)",
    access: { workspace: "reader" },
    query: HistoryQuery,
    cli: {
      command: {
        name: "log",
        summary: "History, newest first",
        group: "Explore",
        args: [WORKSPACE, { name: "PATH", to: "query.path", optional: true, description: "Only changes to this file or folder" }],
        flags: [
          { name: "limit", type: "number", to: "query.limit", value: "N", default: 20, description: `How many commits (default 20, at most ${HISTORY_LIMIT.max})` },
          { name: "files", type: "boolean", to: "query.files", description: "The files each commit changed" },
          { name: "cursor", type: "string", to: "query.cursor", value: "CURSOR", description: "Older commits: the cursor the page before printed" },
        ],
        output: {
          kind: "table",
          rows: "commits",
          columns: [
            { header: "COMMIT", value: "{commit|short}" },
            { header: "DATE", value: "{date|datetime}" },
            { header: "WHO", value: WHO },
            { header: "AGENT", value: "{by.agent}", optional: true },
            { header: "MESSAGE", value: "{message|firstLine}" },
          ],
          details: FILE_LINES,
          footer: ["{next|if:Older commits: the same command with --cursor }{next}"],
          empty: "(no history yet)",
        },
      },
    },
    answers: answer<HistoryResponse>(),
    handler: async ({ ctx, workspace, query }) => {
      const slug = workspace.row.slug;
      const path = asPrefix(query.path);
      const from = query.cursor ? await historyPlace(ctx, slug, query.cursor, query.rev, path) : { rev: await revision(ctx, slug, query.rev), skip: 0 };
      if (!from.rev) return { commits: [], next: null };
      const size = limit(query.limit, HISTORY_LIMIT.default, HISTORY_LIMIT.max);
      // One more than the page says whether there are older ones
      const commits: Commit[] = await ctx.repos.log(slug, {
        rev: from.rev,
        path: path || undefined,
        limit: size + 1,
        skip: from.skip,
        ...(isOn(query.files) ? { files: FILES_PER_CHANGE } : {}),
      });
      const page = commits.slice(0, size);
      const next = commits.length > size ? encodeHistoryCursor({ rev: from.rev, path, skip: from.skip + size }) : null;
      return { commits: present(ctx.db, slug, page, ctx.pathRules.hidden(workspace.row)), next };
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/sync",
    summary: "What changed since a commit, for keeping a copy in step (reset=true: take it as the full tree)",
    access: { workspace: "reader" },
    query: SyncQuery,
    cli: { builtins: SYNC_COMMANDS },
    mcp: { exempt: "keeps a folder of the machine in step; one file at a time is write, rm and mv" },
    answers: answer<SyncResponse>(),
    handler: async ({ ctx, workspace, query }) => {
      const slug = workspace.row.slug;
      const head = await ctx.repos.head(slug);
      const since = query.since || null;
      if (!head) return { head: null, since, reset: since !== null, changes: [] };
      if (since === head) return { head, since, reset: false, changes: [] };
      let from: string | null = null;
      let reset = since !== null;
      let removed: string[] = [];
      if (since) {
        // A base from before a removal from the history is the commit it became (null: nothing before it is left, so
        // everything is new): the copy gets what changed, never a reset that would take its files of those paths away
        const known = await ctx.removals.translate(ctx, workspace.row, since);
        if (known && (known.rev === null || (await ctx.repos.isAncestor(slug, known.rev, head)))) {
          from = known.rev;
          reset = false;
          removed = ctx.removals.removedPaths(workspace.row.id, known.removals);
        }
      }
      // Rejected files never reach anyone's machine, even one that was in the workspace before the rule.
      const hidden = ctx.pathRules.hidden(workspace.row);
      const changes = (await ctx.repos.diff(slug, from, head)).filter((c) => !hidden(c.path, c.mode));
      return { head, since, reset: reset || since === null, changes, ...(removed.length ? { removed } : {}) };
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/search",
    summary: "Find text in the workspace's files, case ignored: each line that has it, or (files=1) each file and how many of its lines have it, with the totals",
    access: { workspace: "reader" },
    query: SearchQuery,
    cli: {
      command: {
        name: "search",
        summary: "Find text in the workspace's files",
        group: "Explore",
        args: [WORKSPACE, { name: "TEXT", to: "query.q", description: "What to look for" }],
        flags: [
          { name: "path", type: "string", to: "query.path", value: "FOLDER", description: "Only inside this folder" },
          { name: "files", type: "boolean", to: "query.files", description: "Only the files that have it, each with how many of its lines do, and how many files and lines in all" },
          { name: "limit", type: "number", to: "query.limit", value: "N", description: `At most this many lines, or files with --files (default ${SEARCH_LIMIT.default}, at most ${SEARCH_LIMIT.max})` },
        ],
        output: {
          kind: "lines",
          rows: "hits",
          // A line: path:12: text. A file (--files): path:3, as grep -c writes it.
          line: "{path}{line|if::}{line}{text|if:: }{text}{lines|if::}{lines}",
          footer: [
            "{total.files|if:Found in }{total.files}{total.files|if: file(s), on }{total.lines}{total.files|if: line(s).}",
            `{complete|map:false=There is more: --limit N for more (at most ${SEARCH_LIMIT.max}) or --path FOLDER for one folder. --files counts every file that has it and its lines.}`,
          ],
          empty: "(nothing found)",
        },
      },
    },
    // A cut answer says how to ask for less; for a search, counting is often what was wanted (2026-11-29: an agent
    // counting the files that named a word spent five minutes searching folder by folder)
    mcp: { less: "files: true, for only the files and how many lines of each have it, with the totals" },
    answers: answer<SearchResponse>(),
    handler: async ({ ctx, workspace, query }) => {
      const slug = workspace.row.slug;
      if (query.q.trim().length < 2) throw badRequest("invalid_query", "Search for at least 2 characters.");
      if (query.q.length > 1000) throw badRequest("invalid_query", "Search for at most 1,000 characters.");
      const files = isOn(query.files);
      const head = await ctx.repos.head(slug);
      if (!head) return files ? { rev: null, hits: [], complete: true, total: { files: 0, lines: 0 } } : { rev: null, hits: [], complete: true };
      const prefix = asPrefix(query.path);
      const n = limit(query.limit, SEARCH_LIMIT.default, SEARCH_LIMIT.max);
      if (files) {
        const found = await ctx.repos.grepFiles(slug, head, query.q, prefix, n);
        return { rev: head, hits: found.files, complete: found.files.length === found.total.files, total: found.total };
      }
      const found = await ctx.repos.grep(slug, head, query.q, prefix, n);
      return { rev: head, hits: found.hits, complete: found.complete };
    },
  }),

  operation({
    method: "POST",
    path: "/workspaces/{workspace}/changes",
    summary: "Write: whole files plus the hash each edit started from; text changed on both sides is merged",
    access: { workspace: "editor" },
    body: ChangeSetBody,
    carriesFiles: true,
    cli: { builtins: SYNC_COMMANDS },
    mcp: { exempt: "keeps a folder of the machine in step; one file at a time is write, rm and mv" },
    answers: answer<ChangeSetResult>(),
    handler: async ({ ctx, me, workspace, body, agent, client }) => {
      // A client may name itself in the change set (the sync engine, the web app); else the router's.
      const result = await writeChanges(ctx, me, workspace, body, { client: body.client || client, agent });
      return reply(result, result.status === "committed" ? 201 : 200);
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/events",
    summary: "Server-Sent Events: ready, then commit on every change; it ends when you can no longer read the workspace",
    access: { workspace: "reader" },
    cli: { builtins: ["watch"] },
    mcp: { exempt: "a stream that stays open, for a synced folder" },
    handler: ({ req, ctx, me, workspace, server }) => {
      server?.timeout?.(req, 0);
      return ctx.live.streams.workspace(me, workspace.row.slug);
    },
  }),
];
