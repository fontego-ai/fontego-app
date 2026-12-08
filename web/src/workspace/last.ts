// The last change of each entry of a folder (GET /tree?last=1), for the grid, the folder list and a file's note. One
// call per folder, asked for at the workspace's head the page shows and kept by it: a new head is another key, so
// nothing stale is ever shown, and nothing newer than the files around it either.

import type { LastChange, TreeResponse } from "../../../core/src/types.ts";
import { api } from "../api.ts";

const KEEP = 64;
const kept = new Map<string, Promise<TreeResponse>>();

/** A folder's entries with their last change, and the folder's own ("" is the top) */
export function lastChanges(slug: string, head: string | null, folder: string): Promise<TreeResponse> {
  // No head, no files: nothing has changed yet
  if (!head) return Promise.resolve({ rev: null, entries: [], last: null, lastComplete: true });
  const key = `${slug}@${head}:${folder}`;
  let p = kept.get(key);
  if (!p) {
    // Not tied to the page: a folder left half loaded is ready when someone comes back to it
    p = api.lastChanges(slug, head, folder);
    kept.set(key, p);
    // An answer the server cut short (a very long history) isn't kept: the next visit asks again and it reads on
    p.then((r) => r.lastComplete === false && kept.delete(key), () => kept.delete(key));
    while (kept.size > KEEP) kept.delete(kept.keys().next().value!);
  }
  return p;
}

/** One entry's last change, from its folder's call; null when there is none (yet) */
export async function lastChangeOf(slug: string, head: string | null, path: string): Promise<LastChange | null> {
  const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const r = await lastChanges(slug, head, folder);
  return r.entries.find((e) => e.path === path)?.last ?? null;
}
