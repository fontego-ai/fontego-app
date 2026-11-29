// A workspace's instructions for agents (core's instructions.ts): the files its admins name for any agent to read
// before working in it. Kept on its row as a JSON list, given with the workspace (workspace_info), and protected for
// that alone (paths.ts), so what every agent there is told comes from its admins only.

import type { WorkspaceRow } from "./workspaces.ts";

/** The files a workspace names for agents to read before working in it, in that order. */
export function instructionsOf(row: Pick<WorkspaceRow, "instructions">): string[] {
  try {
    const paths = JSON.parse(row.instructions ?? "[]") as unknown;
    return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}
