// Connected apps: apps a person let in through OAuth (MCP clients such as claude.ai or Claude Desktop). Theirs in
// Your account, everyone's in Admin, each with what it reaches, when it ends and a button to disconnect it. Connecting
// one happens on the page the app sends its person to (main.ts, renderAuthorize), never here.

import type { AppInfo, PersonRef } from "../../core/src/types.ts";
import { api } from "./api.ts";
import { h, relativeTime } from "./dom.ts";
import { accessText, endsCell, workspacesText } from "./tokens.ts";
import { cliLine, section, table } from "./ui.ts";

/** The app as it calls itself, and under it the host its client id is on (the part that was checked) */
const appCell = (a: AppInfo) => [a.name, h("div", { class: "muted small" }, h("span", { class: "app-host" }, a.host), a.redirectHost ? null : " · on a computer")];

/** Apps that still work; `whose`: everyone's (Admin), with the person in front. `run` draws the page again with what happened. */
export function appsTable(
  list: Array<AppInfo & { user?: PersonRef }>,
  opts: { whose: boolean; run: (action: () => Promise<Node | string>) => Promise<void>; disconnect: (a: AppInfo) => Promise<unknown>; empty: string },
): HTMLElement {
  return table(
    [...(opts.whose ? ["Person"] : []), "App", "Workspaces", "Access", "Ends", "Last used", ""],
    list.map((a) => {
      const disconnect = h("button", { class: "small-button pressable danger", type: "button" }, "Disconnect");
      disconnect.addEventListener("click", async () => {
        disconnect.disabled = true;
        await opts.run(async () => (await opts.disconnect(a), `Disconnected ${a.name} (${a.host})${opts.whose && a.user ? ` of ${a.user.email}` : ""}: it can’t reach anything now.`));
      });
      return [
        ...(opts.whose ? [a.user?.email ?? ""] : []),
        appCell(a),
        workspacesText(a.scope),
        accessText(a.scope),
        endsCell(a.expiresAt),
        a.lastUsedAt ? relativeTime(a.lastUsedAt) : "never",
        disconnect,
      ];
    }),
    opts.empty,
  );
}

/** Your connected apps, in Your account: what they are, and the ones that still work. */
export function appsSection(apps: AppInfo[], run: (action: () => Promise<Node | string>) => Promise<void>): HTMLElement {
  return section(
    "Connected apps",
    h(
      "p",
      { class: "muted small" },
      "Apps you let in through MCP, such as claude.ai or Claude Desktop. Each one reaches only the workspaces you chose, only reads unless you let it write, and ends on its date. Disconnecting one stops it at once.",
    ),
    appsTable(apps, {
      whose: false,
      run,
      disconnect: (a) => api.disconnectMyApp(a.id),
      empty: `No apps connected. To use it from claude.ai or Claude Desktop, add ${location.origin}/mcp there as a custom connector.`,
    }),
    cliLine("fontego account apps disconnect ID"),
  );
}

/** Everyone's connected apps, in Admin › Sessions and tokens. */
export function adminAppsSection(apps: Array<AppInfo & { user: PersonRef }>, run: (action: () => Promise<Node | string>) => Promise<void>): HTMLElement {
  return section(
    "Connected apps",
    h(
      "p",
      { class: "muted small" },
      "Apps people let in through MCP, such as claude.ai or Claude Desktop. Each one reaches only what its person chose, and ends on its date. Disconnecting one stops it at once.",
    ),
    appsTable(apps, { whose: true, run, disconnect: (a) => api.admin.disconnectApp(a.id), empty: "No connected apps." }),
    cliLine("fontego admin apps disconnect ID"),
  );
}
