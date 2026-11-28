// The icons a workspace can have here: core's closed list, as this server knows it (a CLI's own core may be older or
// newer). A workspace's icon is set with PATCH /workspaces/{workspace} (operations.ts); the rules are in icons.ts.

import { WORKSPACE_ICONS, type WorkspaceIconsResponse } from "@fontego/core";
import { answer, operation } from "../http/operation.ts";

export const iconOperations = [
  operation({
    method: "GET",
    path: "/workspace-icons",
    summary: "The icons a workspace can have, each with what it suits, in the order they are offered",
    access: "user",
    cli: {
      command: {
        name: "workspace icons",
        summary: "The icons a workspace can have, and what each suits",
        group: "Workspaces",
        output: {
          kind: "table",
          rows: "icons",
          columns: [
            { header: "ICON", value: "{name}" },
            { header: "SUITS", value: "{themes}" },
          ],
        },
      },
    },
    answers: answer<WorkspaceIconsResponse>(),
    handler: () => ({ icons: WORKSPACE_ICONS.map(({ name, themes }) => ({ name, themes })) }),
  }),
];
