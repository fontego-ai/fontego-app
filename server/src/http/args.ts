// Command arguments that many operations share. Each says where a person picks it from when they leave it out at a
// terminal (`choices`, in @fontego/core): help and the CLI read it, and nothing changes for a script or an agent,
// which still pass the argument.

import type { CommandArg } from "@fontego/core";

/** A workspace, by its id, picked from the ones you can see */
export const WORKSPACE: CommandArg = {
  name: "WORKSPACE",
  to: "path.workspace",
  choices: { from: "/workspaces", rows: "workspaces", value: "{slug}", label: "{name}" },
};

/** Any workspace on the server, archived ones too: for server admins */
export const ANY_WORKSPACE: CommandArg = {
  ...WORKSPACE,
  choices: { from: "/admin/workspaces", rows: "workspaces", value: "{slug}", label: "{name}{archivedAt|if: · archived}" },
};
