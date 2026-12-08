// Writing to a workspace, the one way every write goes: a change set (changes.ts) checked against the workspace's
// paths, then the commit in the change log, with who wrote it, how they had signed in and from which agent, the live
// event that tells everyone's copies to sync, and the writer shown as working there (live/presence.ts).
//
// The commit itself carries who wrote it, by id (User-Id, and Session-Id, Token-Id or App-Id), in its last paragraph, which is
// always the server's. So if the change log can't take the row once the commit is in, the write still stands and is
// answered as written, and the row is rebuilt from the commit, exactly: before the next write to that workspace, and
// when the server starts. Labels can repeat; ids can't. Commits that didn't come through here (an imported history)
// carry no ids, and are never counted as anyone's change.

import type { ChangeSet, ChangeSetResult, Commit, Credential } from "@fontego/core";
import type { AuditCredential } from "../audit/audit.ts";
import type { Context } from "../context.ts";
import { ApiError } from "../errors.ts";
import { scopedAs, type Principal } from "../identity.ts";
import { notifyLive } from "../live/live.ts";
import { archivedError, workspaceAccess } from "../http/router.ts";
import type { WorkspaceAccess } from "../http/operation.ts";
import { applyChangeSet, commitSubject } from "./changes.ts";

/** The commit trailer that says how the writer signed in: "Session: cli joel-laptop", "Token: CI of the website", "App: Claude". */
export const credentialTrailer = (c: Credential): Record<string, string> =>
  c.type === "session" ? { Session: `${c.kind} ${c.label}`.trim() } : c.type === "token" ? { Token: c.label || String(c.id) } : { App: c.label || String(c.id) };

/** The trailer that names a credential by id, which labels can't do */
const ID_TRAILER = { session: "Session-Id", token: "Token-Id", app: "App-Id" } as const;

/** Who writes, for the change log: the person, how they signed in (null on the server itself) and from where. */
export interface Writer {
  user: { id: number; name: string; email: string };
  by: Credential | null;
  client: string;
  agent: string | null;
}

/** The trailers of a commit the server writes: for people (Client, Session, Token or App, Agent), and the exact ids. */
export function writerTrailers(who: Writer): Record<string, string> {
  return {
    Client: who.client,
    ...(who.by ? credentialTrailer(who.by) : {}),
    ...(who.agent ? { Agent: who.agent } : {}),
    "User-Id": String(who.user.id),
    ...(who.by ? { [ID_TRAILER[who.by.type]]: String(who.by.id) } : {}),
  };
}

/** Who wrote a commit, from the ids in its last paragraph; null for a commit the server didn't write. */
export function writerOf(c: Commit): { userId: number; by: AuditCredential | null; client: string; agent: string | null } | null {
  const last = c.message.split(/\n\s*\n/).pop() ?? "";
  const t: Record<string, string> = {};
  for (const line of last.split("\n")) {
    const m = /^([A-Za-z-]+): (.*)$/.exec(line.trim());
    if (m) t[m[1]!] = m[2]!;
  }
  const id = (v: string | undefined) => (v && /^[1-9][0-9]*$/.test(v) ? Number(v) : null);
  const userId = id(t["User-Id"]);
  if (userId === null) return null;
  const by = (Object.entries(ID_TRAILER) as Array<[AuditCredential["type"], string]>)
    .map(([type, trailer]) => ({ type, id: id(t[trailer]) }))
    .find((c): c is AuditCredential => c.id !== null);
  return {
    userId,
    by: by ?? null,
    client: t.Client ?? "",
    agent: t.Agent ?? null,
  };
}

export async function writeChanges(
  ctx: Context,
  me: Principal,
  workspace: WorkspaceAccess,
  changeSet: ChangeSet,
  from: { client: string; agent: string | null },
): Promise<ChangeSetResult> {
  const slug = workspace.row.slug;
  const who: Writer = { user: me.user, by: me.credential, client: from.client, agent: from.agent };
  // While a server admin rewrites its history (removals/), a workspace takes no writes: they come back in a while.
  // Whatever is already in the queue goes before the rewrite.
  ctx.removals.checkWritable(slug);
  // A base from before a rewrite is the commit it became, so a copy that didn't sync since still writes
  if (changeSet.baseCommit) {
    const base = await ctx.removals.translate(ctx, workspace.row, changeSet.baseCommit);
    if (base && base.removals.length) changeSet = { ...changeSet, baseCommit: base.rev };
  }
  // A commit the change log missed comes first, so the log stays in order.
  if (ctx.audit.unrecorded.has(slug)) {
    try {
      await recoverChanges(ctx, slug);
    } catch (e) {
      console.error(`change log of ${slug}: ${(e as Error).message}`);
      throw new ApiError(503, "change_log_unavailable", "The change log can't be written right now, so nothing was written.", "Try again in a moment.");
    }
  }
  const result = await applyChangeSet(
    ctx.repos,
    ctx.queue,
    slug,
    changeSet,
    { name: me.user.name || me.user.email, email: me.user.email },
    writerTrailers(who),
    ctx.config.policy,
    // A write that waited its turn is checked again when it comes: its writer may have been taken out, or the
    // workspace archived, meanwhile (before 2026-11-28 it went through all the same)
    () => {
      const now = workspaceAccess(ctx, me, slug, "editor");
      if (now.row.archived) throw archivedError(slug);
      return {
        guard: ctx.pathRules.guard(now.row, now.role, { scoped: scopedAs(me), person: now.person }),
        union: ctx.pathRules.union(now.row),
        removed: ctx.removals.removedContent(now.row.id),
      };
    },
  );
  if (result.status === "committed") {
    // The commit is in: whatever happens to its row, it was written, and the answer says so.
    try {
      ctx.audit.recordChange({ workspace: slug, commit: result.commit, parent: result.parent, userId: who.user.id, by: who.by, agent: who.agent, client: who.client, paths: result.changes });
    } catch (e) {
      ctx.audit.unrecorded.add(slug);
      console.error(`change log of ${slug}: ${result.commit} is written but not logged (${(e as Error).message}); its row will be rebuilt from the commit`);
    }
    // The commit goes into the activity before anyone hears of it, so whoever gets the event finds it there
    await indexHistory(ctx, slug);
    ctx.upkeep.wrote(slug);
    notifyLive(() => ctx.live.bus.publish({
      type: "commit",
      workspace: slug,
      commit: result.commit,
      parent: result.parent,
      author: { name: me.user.name, email: me.user.email },
      client: who.client,
      agent: who.agent,
      message: commitSubject(changeSet.message, result.changes.length),
      changes: result.changes.map(({ status, path }) => ({ status, path })),
      at: new Date().toISOString(),
    }));
    notifyLive(() => ctx.live.presence.wrote(slug, me, { agent: who.agent, client: who.client, paths: result.changes.map((c) => c.path) }));
  }
  return result;
}

/**
 * After a commit that isn't a change set's: an import into a new workspace (workspaces/import.ts), whose files went
 * through the same checks (checkWrite in changes.ts). One row however many commits a history brings: the import is
 * one action of the importer, at the head. If the row can't be written the import fails, and with it the workspace.
 * No live event: nobody sees the workspace until it is published, and then its people hear of it as a whole.
 */
export async function recordCommit(
  ctx: Context,
  slug: string,
  commit: string,
  parent: string | null,
  changes: Array<{ status: "put" | "delete"; path: string }>,
  who: Writer,
) {
  ctx.audit.recordChange({ workspace: slug, commit, parent, userId: who.user.id, by: who.by, agent: who.agent, client: who.client, paths: changes });
  await indexHistory(ctx, slug);
  ctx.upkeep.wrote(slug);
}

/**
 * Brings the workspace's commits in the activity up to what was just written, before the live event goes out, so
 * whoever gets the event finds it there. A failure doesn't undo the write: the activity says the workspace is behind,
 * and it is read again later (activity/history.ts).
 */
export async function indexHistory(ctx: Context, slug: string) {
  try {
    await ctx.history.catchUp(slug);
  } catch (e) {
    console.error(`history of ${slug}: ${(e as Error).message}; it will be read again later`);
  }
}

/**
 * Logs the commits at the top of a workspace that the change log missed, from the ids each carries, oldest first.
 * It stops at the first commit that is logged, or that the server didn't write. Returns how many it logged.
 */
export async function recoverChanges(ctx: Context, slug: string): Promise<number> {
  return ctx.queue.run(slug, async () => {
    const missing: Array<{ commit: Commit; who: NonNullable<ReturnType<typeof writerOf>> }> = [];
    const batch = 50;
    let rev = await ctx.repos.head(slug);
    walk: while (rev) {
      const commits = await ctx.repos.log(slug, { rev, limit: batch });
      for (const c of commits) {
        const who = ctx.audit.hasChange(slug, c.commit) ? null : writerOf(c);
        if (!who) break walk;
        missing.push({ commit: c, who });
      }
      rev = commits.length === batch ? (commits[batch - 1]!.parents[0] ?? null) : null;
    }
    for (const { commit: c, who } of missing.reverse()) {
      const parent = c.parents[0] ?? null;
      const paths = (await ctx.repos.diff(slug, parent, c.commit)).map(({ status, path, hash }) => ({ status, path, ...(hash ? { hash } : {}) }));
      ctx.audit.recordChange({ workspace: slug, commit: c.commit, parent, userId: who.userId, by: who.by, agent: who.agent, client: who.client, paths, at: c.date });
    }
    ctx.audit.unrecorded.delete(slug);
    return missing.length;
  });
}

/** When the server starts: every workspace's change log, in case it stopped between a commit and its row. */
export async function recoverAllChanges(ctx: Context) {
  const all = ctx.workspaces.listAll();
  // Until its turn comes, a write to one of them checks first.
  for (const w of all) ctx.audit.unrecorded.add(w.slug);
  for (const w of all) {
    try {
      const n = await recoverChanges(ctx, w.slug);
      if (n) console.warn(`change log of ${w.slug}: ${n} commit(s) logged from their ids`);
    } catch (e) {
      console.error(`change log of ${w.slug}: ${(e as Error).message}; it will be tried again before the next write`);
    }
  }
}
