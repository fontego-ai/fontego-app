// The paths a workspace protects (only its admins change them), rejects (nobody writes them) and joins (both additions
// stay), and changing them. The rules themselves, and why each takes whom to change, are in paths.ts.

import { PathRulesResetQuery, type CommandOutput } from "@fontego/core";
import type { Context } from "../context.ts";
import { forbidden } from "../errors.ts";
import { operation } from "../http/operation.ts";
import { WORKSPACE } from "../http/args.ts";
import type { Principal } from "../identity.ts";
import type { PathKind } from "./paths.ts";
import type { WorkspaceRow } from "./workspaces.ts";

const PATTERN = { name: "PATTERN", to: "path.pattern", description: "Like **/AGENTS.md (any folder) or .claude/** (everything under it); quote it" } as const;
const GROUP = "Workspaces";

const rulesTable: CommandOutput = {
  kind: "table",
  rows: "rules",
  columns: [
    { header: "KIND", value: "{kind}" },
    { header: "PATTERN", value: "{pattern}" },
    { header: "FROM", value: "{from|map:workspace=this workspace,instance=instance default,instructions=instructions for agents}" },
  ],
  empty: "(nothing protected, rejected or union)",
};

/** Rejected paths keep code off everyone's machines, so only a server admin changes them. */
function mayChange(me: Principal, kind: PathKind | undefined) {
  if (kind !== "protected" && kind !== "union" && !me.user.isAdmin) {
    throw forbidden("Only a server admin can change a workspace's rejected paths: they keep code off the machines of everyone who syncs.");
  }
}

const rules = (ctx: Context, row: WorkspaceRow) => ({ rules: ctx.pathRules.list(row) });

/** What each kind's commands are called, and say: to add a pattern, to take it out, and what it does. */
const KINDS = {
  protected: {
    verbs: ["protect", "unprotect"],
    route: "Protect a path: only the workspace's admins can write it. The workspace gets its own list, starting from the instance's",
    command: "Protect a path: only the workspace's admins can write it",
    remove: "Stop protecting a path",
  },
  rejected: {
    verbs: ["reject", "unreject"],
    route: "Reject a path: nobody can write it (server admins only)",
    command: "Reject a path: nobody can write it, not even admins",
    remove: "Stop rejecting a path",
  },
  union: {
    verbs: ["union", "ununion"],
    route: "Keep both additions in a path: when two people add lines at the same place at once, both stay, the workspace's first",
    command: "Keep both additions in a path: two people adding lines at once both keep theirs",
    remove: "Stop keeping both additions in a path: they clash again, as anywhere else",
  },
} as const;

function change(kind: PathKind, add: boolean) {
  const k = KINDS[kind];
  const verb = k.verbs[add ? 0 : 1];
  return operation({
    method: add ? "PUT" : "DELETE",
    path: `/workspaces/{workspace}/paths/${kind}/{+pattern}`,
    summary: add ? k.route : kind === "rejected" ? `${k.remove} (server admins only)` : k.remove,
    access: { workspace: "admin" },
    cli: {
      command: {
        name: `workspace paths ${verb}`,
        summary: add ? k.command : k.remove,
        group: GROUP,
        ...(kind === "rejected" ? { admin: true } : {}),
        args: [WORKSPACE, PATTERN],
        output: { kind: "message", text: `{$PATTERN} is ${add ? "" : "no longer "}${kind} in {$WORKSPACE}.` },
      },
    },
    handler: ({ ctx, me, workspace, params }) => {
      mayChange(me, kind);
      if (add) ctx.pathRules.add(workspace.row, kind, params.pattern);
      else ctx.pathRules.remove(workspace.row, kind, params.pattern);
      return rules(ctx, workspace.row);
    },
  });
}

export const pathOperations = [
  operation({
    method: "GET",
    path: "/workspaces/{workspace}/paths",
    summary: "The paths a workspace protects (only its admins write them), rejects (nobody writes them) and joins (union: both additions stay)",
    access: { workspace: "reader" },
    cli: {
      command: {
        name: "workspace paths",
        summary: "What only admins can write in a workspace, what nobody can, and where both additions stay",
        group: GROUP,
        args: [WORKSPACE],
        output: rulesTable,
      },
    },
    handler: ({ ctx, workspace }) => rules(ctx, workspace.row),
  }),
  change("protected", true),
  change("protected", false),
  change("rejected", true),
  change("rejected", false),
  change("union", true),
  change("union", false),
  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/paths",
    summary: "Go back to the instance's default protected and rejected paths, or one kind's (rejected: server admins only; union: none)",
    access: { workspace: "admin" },
    query: PathRulesResetQuery,
    cli: {
      command: {
        name: "workspace paths reset",
        summary: "Go back to the instance's default protected and rejected paths",
        group: GROUP,
        args: [WORKSPACE],
        flags: [{ name: "kind", type: "string", to: "query.kind", value: "KIND", description: "Only protected, only rejected, or only union (which empties it)" }],
        output: rulesTable,
      },
    },
    handler: ({ ctx, me, workspace, query }) => {
      mayChange(me, query.kind);
      ctx.pathRules.reset(workspace.row, query.kind);
      return rules(ctx, ctx.workspaces.get(workspace.row.slug)!);
    },
  }),
];
