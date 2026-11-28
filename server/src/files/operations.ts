// The files of a workspace: reading them (tree, files, history, search), keeping a copy in step (sync, events) and
// writing them (change sets).

import { ChangeSetBody, type Credential, FileQuery, HistoryQuery, looksLikeText, normalizePath, normalizePrefix, PathError, SearchQuery, SyncQuery, TreeQuery } from "@fontego/core";
import type { Context } from "../context.ts";
import { badRequest, notFound } from "../errors.ts";
import { json } from "../http/respond.ts";
import { operation } from "../http/operation.ts";
import { applyChangeSet } from "./changes.ts";
import { sseStream } from "./events.ts";

const WORKSPACE = { name: "WORKSPACE", to: "path.workspace" } as const;
const SYNC_COMMANDS = ["clone", "link", "sync", "watch"];

const isOn = (v: string | undefined) => v === "1" || v === "true";

/** The commit trailer that says how the writer signed in: "Session: cli joel-laptop" or "Token: ci (agent)". */
const credentialTrailer = (c: Credential): Record<string, string> =>
  c.type === "session" ? { Session: `${c.kind} ${c.label}`.trim() } : { Token: `${c.label || c.id} (${c.kind})` };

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

/** The revision asked for, or the head; 404 if it doesn't exist. */
async function revision(ctx: Context, slug: string, asked: string | undefined): Promise<string | null> {
  if (!asked) return ctx.repos.head(slug);
  const r = await ctx.repos.resolve(slug, asked);
  if (!r) throw notFound(`Revision ${asked} doesn't exist in "${slug}".`);
  return r;
}

export const fileOperations = [
  operation({
    method: "GET",
    path: "/workspaces/{workspace}/tree",
    summary: "The files and folders in a folder (recursive=1 for everything below it)",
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
        ],
        output: {
          kind: "table",
          rows: "entries",
          columns: [
            { header: "PATH", value: "{path}{type|map:tree=/}" },
            { header: "SIZE", value: "{size|bytes}" },
          ],
          empty: "(empty)",
        },
      },
    },
    handler: async ({ ctx, workspace, query }) => {
      const slug = workspace.row.slug;
      const r = await revision(ctx, slug, query.rev);
      if (!r) return { rev: null, entries: [] };
      return { rev: r, entries: await ctx.repos.tree(slug, r, asPrefix(query.path), isOn(query.recursive)) };
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/files/{+path}",
    summary: "A file's content (meta=1 for its hash, mode and size instead; download=1 to save it)",
    access: { workspace: "reader" },
    query: FileQuery,
    cli: {
      command: {
        name: "cat",
        summary: "Print a file",
        group: "Explore",
        args: [WORKSPACE, { name: "PATH", to: "path.path" }],
        flags: [{ name: "rev", type: "string", to: "query.rev", value: "REV", description: "As it was at this commit" }],
        output: { kind: "raw", meta: { hash: "x-blob-hash", mode: "x-file-mode", rev: "x-rev" } },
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
      return new Response(bytes, {
        headers: {
          "content-type": looksLikeText(bytes) ? "text/plain; charset=utf-8" : "application/octet-stream",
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
    summary: "Commits, newest first, of the workspace or of one path",
    access: { workspace: "reader" },
    query: HistoryQuery,
    cli: {
      command: {
        name: "log",
        summary: "History, newest first",
        group: "Explore",
        args: [WORKSPACE, { name: "PATH", to: "query.path", optional: true, description: "Only changes to this file or folder" }],
        flags: [{ name: "limit", type: "number", to: "query.limit", value: "N", default: 20, description: "How many commits (default 20)" }],
        output: {
          kind: "table",
          rows: "commits",
          columns: [
            { header: "COMMIT", value: "{commit|short}" },
            { header: "DATE", value: "{date|datetime}" },
            { header: "AUTHOR", value: "{author.name|or:author.email}" },
            { header: "MESSAGE", value: "{message|firstLine}" },
          ],
          empty: "(no history yet)",
        },
      },
    },
    handler: async ({ ctx, workspace, query }) => {
      const slug = workspace.row.slug;
      const r = await revision(ctx, slug, query.rev);
      if (!r) return { commits: [] };
      const path = asPrefix(query.path) || undefined;
      return { commits: await ctx.repos.log(slug, { rev: r, path, limit: limit(query.limit, 50, 500) }) };
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/sync",
    summary: "What changed since a commit, for keeping a copy in step (reset=true: take it as the full tree)",
    access: { workspace: "reader" },
    query: SyncQuery,
    cli: { builtins: SYNC_COMMANDS },
    handler: async ({ ctx, workspace, query }) => {
      const slug = workspace.row.slug;
      const head = await ctx.repos.head(slug);
      const since = query.since || null;
      if (!head) return { head: null, since, reset: since !== null, changes: [] };
      if (since === head) return { head, since, reset: false, changes: [] };
      let from: string | null = null;
      if (since) {
        const known = await ctx.repos.resolve(slug, since);
        if (known && (await ctx.repos.isAncestor(slug, known, head))) from = known;
      }
      const reset = since !== null && from === null;
      return { head, since, reset: reset || since === null, changes: await ctx.repos.diff(slug, from, head) };
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/search",
    summary: "Find text in the workspace's files",
    access: { workspace: "reader" },
    query: SearchQuery,
    cli: {
      command: {
        name: "search",
        summary: "Find text in the workspace's files",
        group: "Explore",
        args: [WORKSPACE, { name: "TEXT", to: "query.q" }],
        flags: [
          { name: "path", type: "string", to: "query.path", value: "FOLDER", description: "Only inside this folder" },
          { name: "limit", type: "number", to: "query.limit", value: "N", description: "At most this many lines (default 100)" },
        ],
        output: { kind: "lines", rows: "hits", line: "{path}:{line}: {text}", empty: "(nothing found)" },
      },
    },
    handler: async ({ ctx, workspace, query }) => {
      const slug = workspace.row.slug;
      if (query.q.trim().length < 2) throw badRequest("invalid_query", "Search for at least 2 characters.");
      const head = await ctx.repos.head(slug);
      if (!head) return { hits: [] };
      return { hits: await ctx.repos.grep(slug, head, query.q, asPrefix(query.path), limit(query.limit, 100, 1000)) };
    },
  }),

  operation({
    method: "POST",
    path: "/workspaces/{workspace}/changes",
    summary: "Write: whole files plus the hash each edit started from; text changed on both sides is merged",
    access: { workspace: "editor" },
    body: ChangeSetBody,
    cli: { builtins: SYNC_COMMANDS },
    handler: async ({ ctx, me, workspace, body, agent }) => {
      const slug = workspace.row.slug;
      const client = body.client || "api";
      const result = await applyChangeSet(
        ctx.repos,
        ctx.queue,
        slug,
        body,
        { name: me.user.name || me.user.email, email: me.user.email },
        { Client: client, ...credentialTrailer(me.credential), ...(agent ? { Agent: agent } : {}) },
        ctx.config.policy,
      );
      if (result.status === "committed") {
        ctx.audit.recordChange({
          workspace: slug,
          commit: result.commit,
          parent: result.parent,
          userId: me.user.id,
          by: me.credential,
          agent,
          client,
          paths: result.changes,
        });
        ctx.bus.publish({
          type: "commit",
          workspace: slug,
          commit: result.commit,
          parent: result.parent,
          author: { name: me.user.name, email: me.user.email },
          client,
          changes: result.changes.map(({ status, path }) => ({ status, path })),
          at: new Date().toISOString(),
        });
      }
      return json(result, result.status === "committed" ? 201 : 200);
    },
  }),

  operation({
    method: "GET",
    path: "/workspaces/{workspace}/events",
    summary: "Server-Sent Events: ready, then commit on every change",
    access: { workspace: "reader" },
    cli: { builtins: ["watch"] },
    handler: ({ req, ctx, workspace, server }) => {
      server?.timeout?.(req, 0);
      return new Response(sseStream(ctx.bus, workspace.row.slug), {
        headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" },
      });
    },
  }),
];
