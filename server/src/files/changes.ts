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
  symlinkTarget,
  type ChangeOp,
  type ChangeSet,
  type ChangeSetResult,
  type Conflict,
} from "@fontego/core";
import { ApiError, badRequest } from "../errors.ts";
import { mergeText } from "../git.ts";
import { checkFile, type Policy } from "../policy.ts";
import { StaleHeadError, type Entry, type RepoStore, type WriteChange } from "../storage/types.ts";
import type { PathGuard } from "../workspaces/paths.ts";
import { unionOfAdditions } from "./union.ts";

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

/**
 * Where a symlink points, by core's rule (symlinkTarget), which every client applies too: it keeps every link inside
 * the workspace however links combine. A refusal is a 422 that names the file, like the other refusals of one file, so
 * sync sets that link aside and sends the rest.
 */
function checkSymlink(path: string, bytes: Uint8Array) {
  try {
    symlinkTarget(path, bytes);
  } catch (e) {
    if (e instanceof PathError) throw new ApiError(422, e.code, e.message, e.hint, { path });
    throw e;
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

/** What a change set is checked against when its turn comes: who may write what, and where both additions are kept. */
export interface WriteRules {
  guard: PathGuard;
  /** Whether a path is in the workspace's union list (workspaces/paths.ts): there, two additions at one place both stay */
  union?: (path: string) => boolean;
  /** Whether a content was taken out of the workspace's history (removals/): it never comes in again */
  removed?: (hash: string) => boolean;
}

interface Plan {
  changes: Map<string, WriteChange>;
  conflicts: Conflict[];
  merged: Set<string>;
}

async function plan(store: RepoStore, ws: string, head: string | null, req: ChangeSet, policy: Policy, rules: WriteRules): Promise<Plan> {
  const { guard, union = () => false, removed } = rules;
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
      // What a server admin took out of the history doesn't come back: not that content, anywhere, nor an edit of it.
      // A 422 that names the file, so a client sets it aside and sends the rest (an old CLI too).
      if (removed && (removed(newHash) || (op.baseHash && removed(op.baseHash)))) {
        throw new ApiError(
          422,
          "removed_from_history",
          removed(newHash)
            ? `${path}: this content was taken out of the workspace's history by a server admin, so it can't come back.`
            : `${path} is an edit of a version that was taken out of the workspace's history by a server admin, so it can't come back.`,
          "It stays on your machine and isn't sent: move it out of the synced folder if you need it. A file with other contents can go at that path.",
          { path },
        );
      }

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
      // In the union list, two additions at the same place both stay, the workspace's first, if neither side took out
      // or changed a line of the base (union.ts)
      const joined = result.clean || !union(path) ? null : unionOfAdditions(base, theirs, bytes);
      if (!result.clean && !joined) {
        conflicts.push({ path, reason: "merge", currentHash: current.hash, message: `${path} changed on both sides in the same lines.` });
        continue;
      }
      merged.add(path);
      await preparePut(path, joined ?? result.bytes, mode);
    } else if (op.op === "delete") {
      const path = asPath(op.path, "delete");
      claim(path);
      const current = await entryAtHead(path);
      if (!current) continue; // already gone
      if (current.hash !== op.baseHash) {
        // A folder has no version of its own to send back: its hash only says it isn't the one that was read
        const folder = current.type === "tree";
        conflicts.push({ path, reason: "changed", currentHash: folder ? null : current.hash, message: folder ? `${path} is a folder that isn't as you read it.` : `${path} changed since you read it.` });
        continue;
      }
      if (current.type === "tree") {
        // The folder exactly as it was read (its hash): it goes whole, each file checked as if deleted alone
        for (const f of await store.tree(ws, head!, path, true)) {
          if (touched.has(f.path)) throw badRequest("duplicate_path", `${f.path} is in ${path}, which this change set deletes, and in another operation.`);
          touched.add(f.path);
          guard(f.path, "remove", f.mode === "120000");
          changes.set(f.path, { kind: "delete", path: f.path });
        }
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

  conflicts.push(...(await filesAbove(store, ws, head, changes)));
  return { changes, conflicts, merged };
}

/**
 * A file can't sit inside a file, one at the head or one this change set puts: Git would silently drop one of them.
 * The change set is looked at first, every folder of every path (before 2026-11-28 a file put inside another put in
 * the same change set, under a folder the head didn't have, got through, and the commit lost one). The head is asked
 * in a few reads for all the paths at once, never a git call per folder (300 folders deep, 50 files took 42 seconds):
 * along a path the folders the head has come first, then at most one file, then nothing, so for each path a binary
 * search finds where its folders end and only that one is looked at.
 */
async function filesAbove(store: RepoStore, ws: string, head: string | null, changes: Map<string, WriteChange>): Promise<Conflict[]> {
  const puts = [...changes.values()].filter((c) => c.kind === "put").map((c) => c.path);
  const putSet = new Set(puts);
  const deleted = new Set([...changes.values()].filter((c) => c.kind === "delete").map((c) => c.path));
  const conflicts: Conflict[] = [];
  // Each path's folders, from the top: folders[i - 1] is its first i names
  const foldersOf = (path: string) => [...path.matchAll(/\//g)].map((m) => path.slice(0, m.index));
  // Each path still to look at in the head: its first `known` folders are folders there, and none past `upTo` can be
  const searching: Array<{ path: string; folders: string[]; known: number; upTo: number }> = [];
  for (const path of puts) {
    const folders = foldersOf(path);
    const inSet = folders.find((f) => putSet.has(f));
    if (inSet !== undefined) {
      conflicts.push({ path, reason: "exists", currentHash: null, message: `${inSet} is a file in this change set; ${path} can't be inside it.` });
      continue;
    }
    if (head && folders.length) searching.push({ path, folders, known: 0, upTo: folders.length });
  }
  if (!head) return conflicts;
  for (let open = searching.filter((p) => p.known < p.upTo); open.length; open = open.filter((p) => p.known < p.upTo)) {
    const mids = open.map((p) => Math.ceil((p.known + p.upTo) / 2));
    const kinds = await store.kinds(ws, head, open.map((p, k) => p.folders[mids[k]! - 1]!));
    open.forEach((p, k) => (kinds[k]?.type === "tree" ? (p.known = mids[k]!) : (p.upTo = mids[k]! - 1)));
  }
  // Where each path's folders end at the head: a file there, unless this change set deletes it, is in the way
  const ends = searching.filter((p) => p.known < p.folders.length);
  const kinds = await store.kinds(ws, head, ends.map((p) => p.folders[p.known]!));
  ends.forEach((p, k) => {
    const at = p.folders[p.known]!;
    if (kinds[k]?.type === "blob" && !deleted.has(at)) {
      conflicts.push({ path: p.path, reason: "exists", currentHash: kinds[k]!.hash, message: `${at} is a file; ${p.path} can't be inside it.` });
    }
  });
  return conflicts;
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
  /**
   * Asked once the write's turn in the queue comes, and what it gives are the rules: whether the writer may still
   * write there then (still a member, the workspace not archived meanwhile), with which role, and the workspace's
   * union list as it is then. It throws when not.
   */
  admit: () => WriteRules = () => ({ guard: () => {} }),
): Promise<ChangeSetResult> {
  return queue.run(ws, async () => {
    const rules = admit();
    for (let attempt = 0; ; attempt++) {
      const head = await store.head(ws);
      if (req.baseCommit) {
        const base = await store.resolve(ws, req.baseCommit);
        if (!base) {
          throw new ApiError(409, "unknown_base", `baseCommit ${req.baseCommit} is not in this workspace.`, "Sync again and resend your changes.");
        }
      }
      const p = await plan(store, ws, head, req, policy, rules);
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
