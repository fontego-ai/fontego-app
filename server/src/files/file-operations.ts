// Writing one file without a copy of the workspace, for agents and scripts: write, delete and move. Each is a change
// set of one operation underneath (write.ts), so the same checks hold as for sync: secrets, size, the workspace's
// protected and rejected paths, an archived workspace. And the same merge: an edit names the version it started
// from, and text changed elsewhere meanwhile is merged; a stale edit that can't be merged fails, and nothing is
// overwritten.

import {
  FileDeleteBody,
  FileMoveBody,
  FileWriteBody,
  normalizePath,
  PathError,
  type ChangeOp,
  type ChangeSetResult,
  type CommandOutput,
  type Conflict,
  type Role,
} from "@fontego/core";
import type { Context } from "../context.ts";
import { ApiError, badRequest } from "../errors.ts";
import { answer, operation } from "../http/operation.ts";
import { reply, type Reply } from "../http/respond.ts";
import type { Principal } from "../identity.ts";
import type { WorkspaceRow } from "../workspaces/workspaces.ts";
import { writeChanges } from "./write.ts";

const WORKSPACE = { name: "WORKSPACE", to: "path.workspace" } as const;
const GROUP = "Write";
const BASE = { name: "base", type: "string", to: "body.baseHash", value: "HASH", description: "Hash of the version you start from (fontego cat WORKSPACE PATH --json)" } as const;
const MESSAGE = { name: "message", short: "m", type: "string", to: "body.message", value: "TEXT", description: "What changed (the commit message)" } as const;

const written: CommandOutput = {
  kind: "lines",
  rows: "changes",
  line: "{status|map:put=Wrote,delete=Deleted} {path}{merged|if: (merged with a change made meanwhile)}{hash|if:. Its hash is now }{hash}",
  empty: "Nothing changed: it was already like that.",
};

/** The CLI says so in its user agent; anything else that doesn't say is the API. */
const clientOf = (req: Request) => ((req.headers.get("user-agent") ?? "").startsWith("fontego-cli/") ? "fontego" : "api");

function asPath(raw: string, what: string): string {
  try {
    return normalizePath(raw);
  } catch (e) {
    if (e instanceof PathError) throw badRequest(e.code, `${what}: ${e.message}`, e.hint);
    throw e;
  }
}

function needBase(base: string | undefined, slug: string, path: string): string {
  if (base) return base;
  throw badRequest("base_required", `Say which version of ${path} you start from.`, `Its hash: fontego cat ${slug} ${path} --json. Then add --base HASH (baseHash in the API).`);
}

/** What to do about a conflict on one file, for whoever (or whatever agent) sent it. */
function hintFor(c: Conflict, slug: string, op: ChangeOp): string {
  const reread = `Read it again (fontego cat ${slug} ${c.path} --json gives its content and hash), make your change on that version, and send its hash with --base.`;
  if (c.reason === "exists") {
    if (op.op === "move") return "Move it to another name, or delete that file first.";
    if (c.currentHash) return `To change it, read it first (fontego cat ${slug} ${c.path} --json gives its hash) and send that hash with --base.`;
    return "Choose another name.";
  }
  if (c.reason === "missing") return op.op === "put" ? "It's gone: write it again without --base to create it." : "Nothing to do: it's no longer there.";
  return reread;
}

async function writeOne(
  ctx: Context,
  me: Principal,
  workspace: { row: WorkspaceRow; role: Role },
  op: ChangeOp,
  message: string,
  req: Request,
  agent: string | null,
): Promise<Reply<ChangeSetResult>> {
  try {
    const result = await writeChanges(ctx, me, workspace, { baseCommit: null, message, ops: [op] }, { client: clientOf(req), agent });
    return reply(result, result.status === "committed" ? 201 : 200);
  } catch (e) {
    if (e instanceof ApiError && e.code === "conflict") {
      const c = (e.details as { conflicts: Conflict[] }).conflicts[0]!;
      // The change set's message for an existing file speaks of baseHash; the hint already says how, for one file.
      const message = c.reason === "exists" && op.op === "put" ? `${c.path} already exists.` : c.message;
      throw new ApiError(409, "conflict", `${message} Nothing was written.`, hintFor(c, workspace.row.slug, op), e.details);
    }
    throw e;
  }
}

export const fileWriteOperations = [
  operation({
    method: "PUT",
    path: "/workspaces/{workspace}/files/{+path}",
    summary: "Write one whole file: without baseHash only a new one; with it, an edit of that version (text changed elsewhere meanwhile is merged)",
    access: { workspace: "editor" },
    body: FileWriteBody,
    cli: {
      command: {
        name: "write",
        summary: "Write a whole file: a new one, or an edit of the version --base names",
        group: GROUP,
        args: [WORKSPACE, { name: "PATH", to: "path.path" }, { name: "CONTENT", to: "body.content", optional: true, stdin: true, description: "The whole new content" }],
        flags: [{ ...BASE, description: "Hash of the version you edit (fontego cat WORKSPACE PATH --json); left out, only a new file is written" }, MESSAGE],
        output: written,
      },
    },
    answers: answer<ChangeSetResult>(),
    handler: ({ ctx, me, workspace, params, body, req, agent }) => {
      const path = asPath(params.path, "write");
      const op: ChangeOp = { op: "put", path, baseHash: body.baseHash ?? null, content: body.content, contentBase64: body.contentBase64, mode: body.mode };
      return writeOne(ctx, me, workspace, op, body.message || `Write ${path}`, req, agent);
    },
  }),

  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/files/{+path}",
    summary: "Delete one file, naming the version you delete (baseHash): if it changed since, nothing is deleted",
    access: { workspace: "editor" },
    body: FileDeleteBody,
    cli: {
      command: {
        name: "rm",
        summary: "Delete a file, if it is still the version --base names",
        group: GROUP,
        args: [WORKSPACE, { name: "PATH", to: "path.path" }],
        flags: [BASE, MESSAGE],
        output: written,
      },
    },
    answers: answer<ChangeSetResult>(),
    handler: ({ ctx, me, workspace, params, body, req, agent }) => {
      const path = asPath(params.path, "rm");
      const op: ChangeOp = { op: "delete", path, baseHash: needBase(body.baseHash, workspace.row.slug, path) };
      return writeOne(ctx, me, workspace, op, body.message || `Delete ${path}`, req, agent);
    },
  }),

  operation({
    method: "POST",
    path: "/workspaces/{workspace}/move",
    summary: "Move or rename one file, naming the version you move (baseHash); the new name must be free",
    access: { workspace: "editor" },
    body: FileMoveBody,
    cli: {
      command: {
        name: "mv",
        summary: "Move or rename a file, if it is still the version --base names",
        group: GROUP,
        args: [WORKSPACE, { name: "FROM", to: "body.from" }, { name: "TO", to: "body.to" }],
        flags: [BASE, MESSAGE],
        output: written,
      },
    },
    answers: answer<ChangeSetResult>(),
    handler: ({ ctx, me, workspace, body, req, agent }) => {
      const from = asPath(body.from, "mv (from)");
      const to = asPath(body.to, "mv (to)");
      const op: ChangeOp = { op: "move", from, to, baseHash: needBase(body.baseHash, workspace.row.slug, from) };
      return writeOne(ctx, me, workspace, op, body.message || `Move ${from} to ${to}`, req, agent);
    },
  }),
];
