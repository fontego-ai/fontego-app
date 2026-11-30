// The extensions installed with this server, for the web app to offer their views and for people to see what there is.

import type { ExtensionsResponse } from "@fontego/core";
import { answer, operation } from "../http/operation.ts";
import { extensionInfo, readExtensions } from "./extensions.ts";

export const extensionOperations = [
  operation({
    method: "GET",
    path: "/extensions",
    summary:
      "The extensions installed with this server and the views each adds (a view of a workspace's files, beside the grid and the tree), each with the address of its page; one with a problem has no views until it is fixed",
    access: "user",
    cli: {
      command: {
        name: "extensions",
        summary: "The extensions installed with this server and the views each adds to the web app",
        group: "Explore",
        output: {
          kind: "table",
          rows: "extensions",
          columns: [
            { header: "EXTENSION", value: "{id}" },
            { header: "VERSION", value: "{version|dash}" },
            { header: "VIEWS", value: "{views|join:name|dash}" },
            { header: "DESCRIPTION", value: "{description|dash}" },
            { header: "PROBLEM", value: "{problem}", optional: true },
          ],
          empty: "(no extensions on this server)",
        },
      },
    },
    // Its views are pages for the web app to show; an agent reads the workspace itself.
    mcp: { exempt: "the views of extensions are pages the web app shows; an agent reads the workspace through the other tools" },
    answers: answer<ExtensionsResponse>(),
    handler: ({ ctx }) => ({ extensions: readExtensions(ctx.config).extensions.map(extensionInfo) }),
  }),
];
