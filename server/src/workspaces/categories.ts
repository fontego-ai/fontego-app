// The categories workspaces are listed under. An instance may fix the list (setting workspaces.categories): then a
// workspace's category is one of it, spelled as the list spells it, or none. Without a list, a category is any text.
// The server knows nothing of what they mean: they are data, like the paths a workspace protects.
//
// A workspace keeps a category that isn't in the list (it had it before the list, or the list changed) until someone
// changes its category: the check is on the new value only.

import type { CategoriesResponse } from "@fontego/core";
import { ApiError } from "../errors.ts";
import type { Settings } from "../settings/settings.ts";
import type { Viewer, Workspaces } from "./workspaces.ts";

/** The instance's list; empty when any text goes. */
export const categoryList = (settings: Settings): string[] => (settings.get("workspaces.categories") as string[] | null) ?? [];

/**
 * The category to keep for a workspace: "" (none), or with a list, the list's own spelling of it (case doesn't
 * count, so an agent typing "clients" gets "Clients"). Anything else in a fixed list is refused, naming the list.
 */
export function checkCategory(settings: Settings, category: string): string {
  const wanted = category.trim();
  const list = categoryList(settings);
  if (!wanted || !list.length) return wanted;
  const found = list.find((c) => c.toLowerCase() === wanted.toLowerCase());
  if (found) return found;
  throw new ApiError(
    422,
    "invalid_category",
    `"${wanted}" is not one of this Fontego's categories: ${list.join(", ")}.`,
    "Use one of them, or none. A server admin changes the list: fontego admin settings set workspaces.categories LIST.",
    { categories: list },
  );
}

/**
 * The categories someone can use: the fixed list in its order, or else the ones in use, by name. Each with how many
 * of the workspaces they see have it, so the count never tells them of a workspace they don't see.
 */
export function categoriesFor(settings: Settings, workspaces: Workspaces, viewer: Viewer): CategoriesResponse {
  const list = categoryList(settings);
  const counts = new Map<string, number>();
  for (const w of workspaces.visibleTo(viewer)) if (w.category) counts.set(w.category, (counts.get(w.category) ?? 0) + 1);
  // By name as people read it; two that differ only in case, always in the same order.
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0);
  const names = list.length ? list : [...counts.keys()].sort(byName);
  return { fixed: list.length > 0, categories: names.map((name) => ({ name, workspaces: counts.get(name) ?? 0 })) };
}
