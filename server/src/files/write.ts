// Writing to a workspace, the one way every write goes: a change set (changes.ts) checked against the workspace's
// paths, then the commit in the change log, with who wrote it, how they had signed in and from which agent, and the
// live event that tells everyone's copies to sync.

import type { ChangeSet, ChangeSetResult, Credential, Role } from "@fontego/core";
import type { Context } from "../context.ts";
import type { Principal } from "../identity.ts";
import type { WorkspaceRow } from "../workspaces/workspaces.ts";
import { applyChangeSet } from "./changes.ts";

/** The commit trailer that says how the writer signed in: "Session: cli joel-laptop" or "Token: ci (agent)". */
const credentialTrailer = (c: Credential): Record<string, string> =>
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
    ctx.audit.recordChange({ workspace: slug, commit: result.commit, parent: result.parent, userId: me.user.id, by: me.credential, agent, client, paths: result.changes });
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
  return result;
}
