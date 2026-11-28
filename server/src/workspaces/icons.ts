// A workspace's icon: one of core's closed list (icons.ts) or none, chosen by its admins to tell it apart at a glance.
// The server only keeps and checks the name; how each looks is up to the clients (the web app draws them).

import { iconsFor, isNoIcon, isWorkspaceIcon, WORKSPACE_ICON_NAMES, type WorkspaceIcon } from "@fontego/core";
import { ApiError } from "../errors.ts";

/**
 * The icon a workspace shows: its name, when this version knows it. A name it doesn't know (a newer server wrote it,
 * and this one came back) is none, so clients are never given an icon they can't draw.
 */
export const iconOf = (row: { icon: string | null }): WorkspaceIcon | null => (isWorkspaceIcon(row.icon) ? row.icon : null);

/**
 * The icon asked for: null for none (nothing, empty or "none"), or a name of the list, in any case. Anything else is
 * refused with the icons whose themes speak of what was asked ("legal" → scales), and the whole list in the details.
 */
export function checkIcon(raw: string | null): WorkspaceIcon | null {
  if (isNoIcon(raw)) return null;
  const name = raw!.trim().toLowerCase();
  if (isWorkspaceIcon(name)) return name;
  const suits = iconsFor(name).slice(0, 5);
  throw new ApiError(
    422,
    "invalid_icon",
    `"${raw!.trim()}" is not one of Fontego's icons.`,
    `${suits.length ? `For ${name}: ${suits.join(", ")}. ` : ""}All of them, with what each suits: fontego workspace icons. none takes it away.`,
    { icons: WORKSPACE_ICON_NAMES },
  );
}
