// Writing to a workspace, the one way every write goes: a change set (changes.ts) checked against the workspace's
// paths, then the commit in the change log, with who wrote it, how they had signed in and from which agent, and the
// live event that tells everyone's copies to sync.

import type { ChangeSet, ChangeSetResult, Credential, Role } from "@fontego/core";
import type { Context } from "../context.ts";
import type { Principal } from "../identity.ts";
import type { WorkspaceRow } from "../workspaces/workspaces.ts";
import { applyChangeSet } from "./changes.ts";

/** The commit trailer that says how the writer signed in: "Session: cli joel-laptop" or "Token: ci (agent)". */
export const credentialTrailer = (c: Credential): Record<string, string> =>
  c.type === "session" ? { Session: `${c.kind} ${c.label}`.trim() } : { Token: `${c.label || c.id} (${c.kind})` };

export async function writeChanges(
  ctx: Context,
  me: Principal,
  workspace: { row: WorkspaceRow; role: Role },
  changeSet: ChangeSet,
  from: { client: string; agent: string | null },
): Promise<ChangeSetResult> {
  const slug = workspace.row.slug;
  const { client, agent } = from;
  const result = await applyChangeSet(
    ctx.repos,
    ctx.queue,
    slug,
    changeSet,
    { name: me.user.name || me.user.email, email: me.user.email },
    { Client: client, ...credentialTrailer(me.credential), ...(agent ? { Agent: agent } : {}) },
    ctx.config.policy,
    ctx.pathRules.guard(workspace.row, workspace.role),
  );
  if (result.status === "committed") {
    recordCommit(ctx, slug, result.commit, result.parent, result.changes, { user: me.user, by: me.credential, client, agent });
  }
  return result;
}

/** Who writes, for the change log: the person, how they signed in (null on the server itself) and from where. */
export interface Writer {
  user: { id: number; name: string; email: string };
  by: Credential | null;
  client: string;
  agent: string | null;
}

/**
 * After a commit: the change log notes who wrote it, and the live event tells everyone's copies to sync. Change sets
 * come here through writeChanges; an import into a new workspace (workspaces/import.ts), whose files went through
 * the same checks (checkWrite in changes.ts), comes directly.
 */
export function recordCommit(
  ctx: Context,
  slug: string,
  commit: string,
  parent: string | null,
  changes: Array<{ status: "put" | "delete"; path: string }>,
  who: Writer,
) {
  ctx.audit.recordChange({ workspace: slug, commit, parent, userId: who.user.id, by: who.by, agent: who.agent, client: who.client, paths: changes });
  ctx.bus.publish({
    type: "commit",
    workspace: slug,
    commit,
    parent,
    author: { name: who.user.name, email: who.user.email },
    client: who.client,
    changes: changes.map(({ status, path }) => ({ status, path })),
    at: new Date().toISOString(),
  });
}
