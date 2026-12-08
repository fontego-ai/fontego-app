// A workspace's tags: free text its admins write, kept one way (normalizeTag in core: lowercase words joined by
// dashes), so one tag is never spelled two ways. They live on the workspace's row, so lists bring them at no cost, and
// counting or filtering them goes over the workspaces someone sees and nothing else: a tag only a workspace you don't
// see has is a tag you never hear of.

import { normalizeTag, type AdminTagsResponse, type TagsResponse } from "@fontego/core";
import { badRequest } from "../errors.ts";
import type { Viewer, Workspaces } from "./workspaces.ts";

/** A workspace's tags, in their order; nothing when what is kept can't be read. */
export function tagsOf(row: { tags: string }): string[] {
  try {
    const v: unknown = JSON.parse(row.tags);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

/** Whether a workspace has every one of these tags (no tags: every workspace has them). */
export function hasTags(row: { tags: string }, wanted: readonly string[]): boolean {
  if (!wanted.length) return true;
  const own = tagsOf(row);
  return wanted.every((t) => own.includes(t));
}

/** A tag named in a path, the way it is kept; 400 when it can't be a tag. */
export function tagFrom(raw: string): string {
  const n = normalizeTag(raw);
  if ("problem" in n) throw badRequest("invalid_tag", `${n.problem[0]!.toUpperCase()}${n.problem.slice(1)}.`, "A tag is words of letters and digits joined by dashes: q4-planning.");
  return n.tag;
}

/**
 * The tags of the workspaces someone sees in their lists (not archived ones), by name, each with how many of those
 * workspaces have it. One query.
 */
export function tagsFor(workspaces: Workspaces, viewer: Viewer): TagsResponse {
  const counts = new Map<string, number>();
  for (const w of workspaces.visibleTo(viewer)) for (const t of tagsOf(w)) counts.set(t, (counts.get(t) ?? 0) + 1);
  return { tags: [...counts.keys()].sort(byTagName).map((name) => ({ name, workspaces: counts.get(name)! })) };
}

/** Every tag of the instance, archived workspaces included, by name: what a server admin renames or removes. One query. */
export function allTags(workspaces: Workspaces): AdminTagsResponse {
  return { tags: workspaces.tagUse().sort((a, b) => byTagName(a.name, b.name)) };
}

/** Tags in the order lists show them: by name, ignoring case and accents, and then as written. */
const byTagName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0);
