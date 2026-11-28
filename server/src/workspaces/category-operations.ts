// The categories workspaces can have here: the instance's list, or the ones in use. The rules are in categories.ts.

import type { CategoriesResponse } from "@fontego/core";
import { answer, operation } from "../http/operation.ts";
import { categoriesFor } from "./categories.ts";

export const categoryOperations = [
  operation({
    method: "GET",
    path: "/categories",
    summary:
      "The categories a workspace can have: the instance's list when it has one (fixed), else the ones in use; each with how many of your workspaces have it",
    access: "user",
    cli: {
      command: {
        name: "categories",
        summary: "The categories a workspace can have here, and how many of yours have each",
        group: "Explore",
        output: {
          kind: "record",
          lines: ["{fixed|map:true=Each workspace here has one of these categories or none.,false=Any text can be a category here.}"],
          list: {
            title: "{fixed|map:true=Categories (with how many of your workspaces have each):,false=In use (with how many of your workspaces have each):}",
            rows: "categories",
            line: "{name} ({workspaces})",
          },
        },
      },
    },
    answers: answer<CategoriesResponse>(),
    handler: ({ ctx, me }) => categoriesFor(ctx.settings, ctx.workspaces, me.user),
  }),
];
