// Change sets: the one way to write. A client sends whole files plus the hash each edit started from; the
// server checks them against the current head, merges text changed on both sides, and writes one commit.
// All or nothing: if any file conflicts, nothing is written and the client gets the list. The shape of a change set
// is checked by its schema (ChangeSetBody in core) before it gets here; this checks what it means.

import {
  blobHash,
  FILE_MODES,
  looksLikeText,
  normalizePath,
  PathError,
  type ChangeOp,
  type ChangeSet,
  type ChangeSetResult,
  type Conflict,
} from "@fontego/core";
import { posix } from "node:path";
import { ApiError, badRequest } from "../errors.ts";
import { mergeText } from "../git.ts";
import { checkFile, type Policy } from "../policy.ts";
import { StaleHeadError, type Entry, type RepoStore, type WriteChange } from "../storage/types.ts";
import type { PathGuard } from "../workspaces/paths.ts";

const MODES: readonly string[] = FILE_MODES;

export interface Author {
  name: string;
  email: string;
}

/** Serializes writes per workspace inside this process; compare-and-swap on the ref covers other processes. */
export class WriteQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.tails.set(key, tail);
    tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

function decodeContent(op: { content?: string; contentBase64?: string }, path: string): Uint8Array {
  const hasText = typeof op.content === "string";
  const hasB64 = typeof op.contentBase64 === "string";
  if (hasText === hasB64) {
    throw badRequest("invalid_op", `put ${path}: send exactly one of "content" (text) or "contentBase64" (binary).`);
  }
  if (hasText) return new TextEncoder().encode(op.content);
  try {
    return new Uint8Array(Buffer.from(op.contentBase64!, "base64"));
  } catch {
    throw badRequest("invalid_op", `put ${path}: contentBase64 is not valid base64.`);
  }
}

function checkSymlink(path: string, bytes: Uint8Array) {
  const target = new TextDecoder().decode(bytes);
  if (!target || target.includes("\0") || target.includes("\n") || target.startsWith("/")) {
    throw badRequest("invalid_symlink", `${path}: a symlink must point to a relative path.`);
  }
  const resolved = posix.normalize(posix.join(posix.dirname(path), target));
  if (resolved === ".." || resolved.startsWith("../")) {
    throw badRequest("path_escapes", `${path}: the symlink points outside the workspace.`);
  }
}

/**
 * The checks every file written goes through, in a change set or an import (workspaces/import/checks.ts): the workspace's
 * protected and rejected paths, the content rules (size, secrets) and where a symlink points. Throws the ApiError
 * that says why not.
 */
export function checkWrite(path: string, bytes: Uint8Array, mode: string, policy: Policy, guard: PathGuard) {
  guard(path, "write", mode === "120000");
  const violation = checkFile(path, bytes, policy);
  if (violation) throw new ApiError(422, violation.code, violation.message, violation.hint, { path });
  if (mode === "120000") checkSymlink(path, bytes);
}

function asPath(value: unknown, what: string): string {
  try {
    return normalizePath(value);
  } catch (e) {
    if (e instanceof PathError) throw badRequest(e.code, `${what}: ${e.message}`, e.hint);
    throw e;
  }
}

interface Plan {
  changes: Map<string, WriteChange>;
  conflicts: Conflict[];
  merged: Set<string>;
}

async function plan(store: RepoStore, ws: string, head: string | null, req: ChangeSet, policy: Policy, guard: PathGuard): Promise<Plan> {
  const changes = new Map<string, WriteChange>();
  const conflicts: Conflict[] = [];
  const merged = new Set<string>();
  const touched = new Set<string>();
  const entryAtHead = (p: string): Promise<Entry | null> => (head ? store.entry(ws, head, p) : Promise.resolve(null));

  const claim = (p: string) => {
    if (touched.has(p)) throw badRequest("duplicate_path", `${p} appears in more than one operation.`);
    touched.add(p);
  };

  // Checked only for what would really change.
  const preparePut = async (path: string, bytes: Uint8Array, mode: string) => {
    checkWrite(path, bytes, mode, policy, guard);
    changes.set(path, { kind: "put", path, bytes, mode });
  };

  for (const raw of req.ops) {
    if (!raw || typeof raw !== "object") throw badRequest("invalid_op", "Each operation must be an object.");
    const op = raw as ChangeOp;

    if (op.op === "put") {
      const path = asPath(op.path, "put");
      claim(path);
      const bytes = decodeContent(op, path);
      if (op.mode !== undefined && !MODES.includes(op.mode)) {
        throw badRequest("invalid_mode", `put ${path}: mode must be one of ${MODES.join(", ")}.`);
      }
      if (op.baseHash !== null && typeof op.baseHash !== "string") {
        throw badRequest("invalid_op", `put ${path}: "baseHash" is required (null for a new file).`);
      }
      const current = await entryAtHead(path);
      if (current?.type === "tree") {
        conflicts.push({ path, reason: "exists", currentHash: null, message: `${path} is a folder.` });
        continue;
      }
      const mode = op.mode ?? current?.mode ?? "100644";
      const newHash = blobHash(bytes);

      if (op.baseHash === null) {
        if (!current) await preparePut(path, bytes, mode);
        else if (current.hash !== newHash) {
          conflicts.push({ path, reason: "exists", currentHash: current.hash, message: `${path} already exists; send its hash as baseHash to edit it.` });
        }
        continue;
      }
      if (!current) {
        conflicts.push({ path, reason: "missing", currentHash: null, message: `${path} was deleted since you read it.` });
        continue;
      }
      if (current.hash === op.baseHash || current.hash === newHash) {
        if (current.hash !== newHash || current.mode !== mode) await preparePut(path, bytes, mode);
        continue;
      }
      // Changed on both sides: try a three-way merge against the version the client started from.
      if (!(await store.hasBlob(ws, op.baseHash))) {
        conflicts.push({ path, reason: "changed", currentHash: current.hash, message: `${path} changed and the base version you sent is unknown.` });
        continue;
      }
      const [base, theirs] = await Promise.all([store.readBlob(ws, op.baseHash), store.readBlob(ws, current.hash)]);
      if (mode === "120000" || !looksLikeText(base) || !looksLikeText(theirs) || !looksLikeText(bytes)) {
        conflicts.push({ path, reason: "binary", currentHash: current.hash, message: `${path} changed on both sides and can't be merged.` });
        continue;
      }
      const result = await mergeText(base, theirs, bytes);
      if (!result.clean) {
        conflicts.push({ path, reason: "merge", currentHash: current.hash, message: `${path} changed on both sides in the same lines.` });
        continue;
      }
      merged.add(path);
      await preparePut(path, result.bytes, mode);
    } else if (op.op === "delete") {
      const path = asPath(op.path, "delete");
      claim(path);
      const current = await entryAtHead(path);
      if (!current) continue; // already gone
      if (current.type === "tree") throw badRequest("invalid_op", `delete ${path}: it's a folder; delete its files.`);
      if (current.hash !== op.baseHash) {
        conflicts.push({ path, reason: "changed", currentHash: current.hash, message: `${path} changed since you read it.` });
        continue;
      }
      guard(path, "remove", current.mode === "120000");
      changes.set(path, { kind: "delete", path });
    } else if (op.op === "move") {
      const from = asPath(op.from, "move (from)");
      const to = asPath(op.to, "move (to)");
      claim(from);
      claim(to);
      const current = await entryAtHead(from);
      if (!current || current.type === "tree") {
        conflicts.push({ path: from, reason: "missing", currentHash: null, message: `${from} doesn't exist.` });
        continue;
      }
      if (current.hash !== op.baseHash) {
        conflicts.push({ path: from, reason: "changed", currentHash: current.hash, message: `${from} changed since you read it.` });
        continue;
      }
      const dest = await entryAtHead(to);
      if (dest) {
        conflicts.push({ path: to, reason: "exists", currentHash: dest.type === "blob" ? dest.hash : null, message: `${to} already exists.` });
        continue;
      }
      guard(from, "remove", current.mode === "120000");
      const bytes = await store.readBlob(ws, current.hash);
      changes.set(from, { kind: "delete", path: from });
      await preparePut(to, bytes, current.mode);
    } else {
      throw badRequest("invalid_op", `Unknown operation "${(op as { op?: unknown }).op}"; use put, delete or move.`);
    }
  }

  // A file can't sit where a folder is, or inside a file: Git would silently drop one of them.
  const puts = [...changes.values()].filter((c) => c.kind === "put").map((c) => c.path);
  const deleted = new Set([...changes.values()].filter((c) => c.kind === "delete").map((c) => c.path));
  const putSet = new Set(puts);
  for (const path of puts) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join("/");
      if (putSet.has(ancestor)) {
        conflicts.push({ path, reason: "exists", currentHash: null, message: `${ancestor} is a file in this change set; ${path} can't be inside it.` });
        break;
      }
      if (deleted.has(ancestor)) continue;
      const e = await entryAtHead(ancestor);
      if (e?.type === "blob") {
        conflicts.push({ path, reason: "exists", currentHash: e.hash, message: `${ancestor} is a file; ${path} can't be inside it.` });
        break;
      }
      if (!e) break; // the folder doesn't exist yet, so nothing deeper does either
    }
  }

  return { changes, conflicts, merged };
}

/** The message of a change set sent without one */
const defaultMessage = (files: number) => `Update ${files} file(s)`;

/** The first line of the message a change set's commit gets. */
export const commitSubject = (message: string, files: number) => (message || defaultMessage(files)).split("\n")[0]!.trim();

export async function applyChangeSet(
  store: RepoStore,
  queue: WriteQueue,
  ws: string,
  req: ChangeSet,
  author: Author,
  trailers: Record<string, string>,
  policy: Policy,
  guard: PathGuard = () => {},
): Promise<ChangeSetResult> {
  return queue.run(ws, async () => {
    for (let attempt = 0; ; attempt++) {
      const head = await store.head(ws);
      if (req.baseCommit) {
        const base = await store.resolve(ws, req.baseCommit);
        if (!base) {
          throw new ApiError(409, "unknown_base", `baseCommit ${req.baseCommit} is not in this workspace.`, "Sync again and resend your changes.");
        }
      }
      const p = await plan(store, ws, head, req, policy, guard);
      if (p.conflicts.length) {
        throw new ApiError(409, "conflict", `${p.conflicts.length} file(s) conflict; nothing was written.`, "Read the current versions, merge, and send again.", {
          head,
          conflicts: p.conflicts,
        });
      }
      const list = [...p.changes.values()];
      const summary = list.map((c) =>
        c.kind === "put"
          ? { status: "put" as const, path: c.path, hash: blobHash(c.bytes), ...(p.merged.has(c.path) ? { merged: true } : {}) }
          : { status: "delete" as const, path: c.path },
      );
      if (list.length === 0) return { status: "unchanged", commit: head ?? "", parent: head, changes: [] };
      try {
        const commit = await store.commit(ws, {
          parent: head,
          changes: list,
          author,
          message: req.message || defaultMessage(list.length),
          trailers,
        });
        if (!commit) return { status: "unchanged", commit: head ?? "", parent: head, changes: [] };
        return { status: "committed", commit, parent: head, changes: summary };
      } catch (e) {
        if (e instanceof StaleHeadError && attempt < 3) continue;
        throw e;
      }
    }
  });
}
