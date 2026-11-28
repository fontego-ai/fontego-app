// What a workspace protects (only its admins write it) and rejects (nobody writes it, and sync never hands it out), as
// the server checks it: the same patterns and the same matching, from core.

import { matchPath, patternReachesBelow } from "../../../core/src/paths.ts";
import type { PathRule } from "../../../core/src/types.ts";
import { h } from "../dom.ts";

export interface PathRules {
  rules: PathRule[];
  isProtected: (path: string, symlink?: boolean) => boolean;
  isRejected: (path: string, symlink?: boolean) => boolean;
  /** Rejected, or Protected for a file, beside its name */
  badge: (path: string, folder: boolean, symlink?: boolean) => HTMLElement | null;
}

export function pathRules(rules: PathRule[]): PathRules {
  const hits = (kind: PathRule["kind"]) => (path: string, symlink = false) =>
    rules.some((r) => r.kind === kind && (matchPath(r.pattern, path) || (symlink && patternReachesBelow(r.pattern, path))));
  const isProtected = hits("protected");
  const isRejected = hits("rejected");
  return {
    rules,
    isProtected,
    isRejected,
    badge: (path, folder, symlink = false) =>
      isRejected(path, symlink)
        ? h("span", { class: "badge rejected" }, "Rejected")
        : !folder && isProtected(path, symlink)
          ? h("span", { class: "badge protected" }, "Protected")
          : null,
  };
}
