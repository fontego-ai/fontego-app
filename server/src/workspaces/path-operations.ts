// The paths a workspace protects (only its admins change them) and rejects (nobody writes them), and changing them.
// The rules themselves, and why each takes whom to change, are in paths.ts.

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
  empty: "(nothing protected or rejected)",
};

/** Rejected paths keep code off everyone's machines, so only a server admin changes them. */
function mayChange(me: Principal, kind: PathKind | undefined) {
  if (kind !== "protected" && !me.user.isAdmin) {
    throw forbidden("Only a server admin can change a workspace's rejected paths: they keep code off the machines of everyone who syncs.");
  }
}

const rules = (ctx: Context, row: WorkspaceRow) => ({ rules: ctx.pathRules.list(row) });

function change(kind: PathKind, add: boolean) {
  const verb = add ? (kind === "protected" ? "protect" : "reject") : kind === "protected" ? "unprotect" : "unreject";
  return operation({
    method: add ? "PUT" : "DELETE",
    path: `/workspaces/{workspace}/paths/${kind}/{+pattern}`,
    summary: add
      ? kind === "protected"
        ? "Protect a path: only the workspace's admins can write it. The workspace gets its own list, starting from the instance's"
        : "Reject a path: nobody can write it (server admins only)"
      : kind === "protected"
        ? "Stop protecting a path"
        : "Stop rejecting a path (server admins only)",
    access: { workspace: "admin" },
    cli: {
      command: {
        name: `workspace paths ${verb}`,
        summary: add
          ? kind === "protected"
            ? "Protect a path: only the workspace's admins can write it"
            : "Reject a path: nobody can write it, not even admins"
          : kind === "protected"
            ? "Stop protecting a path"
            : "Stop rejecting a path",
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
    summary: "The paths a workspace protects (only its admins write them) and rejects (nobody writes them)",
    access: { workspace: "reader" },
    cli: {
      command: {
        name: "workspace paths",
        summary: "What only admins can write, and what nobody can, in a workspace",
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
  operation({
    method: "DELETE",
    path: "/workspaces/{workspace}/paths",
    summary: "Go back to the instance's default paths, for both kinds or one (the rejected ones: server admins only)",
    access: { workspace: "admin" },
    query: PathRulesResetQuery,
    cli: {
      command: {
        name: "workspace paths reset",
        summary: "Go back to the instance's default protected and rejected paths",
        group: GROUP,
        args: [WORKSPACE],
        flags: [{ name: "kind", type: "string", to: "query.kind", value: "KIND", description: "Only protected, or only rejected" }],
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
