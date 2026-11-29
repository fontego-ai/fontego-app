// The paths a workspace protects, the ones it rejects and the ones where both additions are kept. The server knows
// nothing of what is in them: they are lists of patterns, each workspace's own or else the instance's default (settings
// `paths.protected` and `paths.rejected`; the union list has none), and every write is checked against them.
//
// - Protected: only the workspace's admins create, change, move or delete them. By default, what instructs
//   everyone's agents.
// - Rejected: nobody writes them, admins included. By default, files that would run code on the machines of
//   everyone who syncs; a workspace may reject anything else it keeps out (a code folder of one of its people). They
//   are never handed to sync either, so one already in a workspace reaches nobody; an admin can delete it.
// - Union: where two people add lines at the same place of a file at once, both additions stay, the workspace's
//   first, instead of a conflict, as long as neither took out or changed a line (files/union.ts). Notes, logs.
//
// Changing a workspace's protected and union lists takes one of its admins; its rejected list, a server admin.

import type { Database } from "bun:sqlite";
import { MAX_PATH_PATTERNS, matchPath, pathPatternError, patternReachesBelow, type PathRule, type Role } from "@fontego/core";
import { ApiError, badRequest } from "../errors.ts";
import type { Settings } from "../settings/settings.ts";
import { instructionsOf } from "./instructions.ts";
import type { WorkspaceRow } from "./workspaces.ts";

export type PathKind = PathRule["kind"];

const COLUMN = { protected: "protected_paths", rejected: "rejected_paths", union: "union_paths" } as const;

/** Checks one path a change set touches; throws a 422 that names the path, so sync can set that file aside. */
export type PathGuard = (path: string, how: "write" | "remove", symlink: boolean) => void;

export class PathRules {
  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
  ) {}

  /** The patterns in effect for one kind, and whether they are the workspace's own (the union list always is). */
  of(row: WorkspaceRow, kind: PathKind): { patterns: string[]; from: PathRule["from"] } {
    const own = row[COLUMN[kind]];
    if (own !== null) return { patterns: JSON.parse(own) as string[], from: "workspace" };
    return { patterns: (this.settings.get(`paths.${kind as "protected" | "rejected"}`) as string[] | null) ?? [], from: "instance" };
  }

  /** The three lists, and then the files the workspace names as its instructions for agents, which are protected too. */
  list(row: WorkspaceRow): PathRule[] {
    const lists = (["protected", "rejected", "union"] as const).flatMap((kind) => {
      const { patterns, from } = this.of(row, kind);
      return patterns.map((pattern) => ({ kind, pattern, from }));
    });
    return [...lists, ...instructionsOf(row).map((pattern) => ({ kind: "protected" as const, pattern, from: "instructions" as const }))];
  }

  /** Adds a pattern; a workspace on the instance's default gets its own list, starting from that default. */
  add(row: WorkspaceRow, kind: PathKind, pattern: string) {
    const problem = pathPatternError(pattern);
    if (problem) throw badRequest("invalid_pattern", `"${pattern}": ${problem}.`, "For example **/AGENTS.md, or .claude/**.");
    const { patterns } = this.of(row, kind);
    if (!patterns.includes(pattern) && patterns.length >= MAX_PATH_PATTERNS) {
      throw new ApiError(409, "too_many_patterns", `"${row.slug}" already has ${MAX_PATH_PATTERNS} ${kind} paths, the most a list holds.`, `Remove one first, or use ** to cover several: fontego workspace paths ${row.slug}.`);
    }
    if (!patterns.includes(pattern)) this.save(row, kind, [...patterns, pattern]);
    else if (row[COLUMN[kind]] === null) this.save(row, kind, patterns);
  }

  remove(row: WorkspaceRow, kind: PathKind, pattern: string) {
    const { patterns } = this.of(row, kind);
    this.save(row, kind, patterns.filter((p) => p !== pattern));
  }

  /** Back to the instance's default, for one kind or for protected and rejected; the union list's is empty. */
  reset(row: WorkspaceRow, kind?: PathKind) {
    for (const k of kind ? [kind] : (["protected", "rejected"] as const)) {
      this.db.query(`UPDATE workspaces SET ${COLUMN[k]} = ${k === "union" ? "'[]'" : "NULL"} WHERE id = ?`).run(row.id);
    }
  }

  /** Whether a path is in the workspace's union list: there, two additions at the same place both stay. */
  union(row: WorkspaceRow): (path: string) => boolean {
    const patterns = this.of(row, "union").patterns;
    return (path) => patterns.some((p) => matchPath(p, path));
  }

  /**
   * The check every write to this workspace goes through, for someone with this role in it. `scoped`: the write comes
   * with a token or a connected app, which never writes a protected path, whoever its person is (its role is capped
   * below admin); `person`, then, is its person's own role, so a refusal says what that person can do. The files the
   * workspace names as its instructions for agents are protected as well, whatever the lists say: what every agent
   * there is told to read is written by its admins only.
   */
  guard(row: WorkspaceRow, role: Role, opts: { scoped?: "token" | "app"; person?: Role } = {}): PathGuard {
    const rejected = this.of(row, "rejected").patterns;
    const protectedPaths = this.of(row, "protected").patterns;
    const instructions = instructionsOf(row);
    // A symlink also stands for every path below it on the machines that sync it.
    const hit = (patterns: string[], path: string, symlink: boolean) => patterns.find((p) => matchPath(p, path) || (symlink && patternReachesBelow(p, path)));
    const where = `fontego workspace paths ${row.slug}`;
    // What the person can do about it: an admin, through a token or an app, makes the change signed in as themselves
    const credential = opts.scoped === "app" ? "A connected app" : "A token";
    const instead =
      opts.scoped && opts.person === "admin"
        ? `${credential} never writes a protected path, not even an admin's: make this change signed in as yourself, in the web app or with fontego.`
        : "Ask an admin of the workspace to make this change.";
    return (path, how, symlink) => {
      const reject = hit(rejected, path, symlink);
      if (reject && how === "write") {
        // Why it is rejected is the workspace's: its own list may keep out anything (someone's code folder), not only
        // the instance's default of what would run code
        throw new ApiError(
          422,
          "path_rejected",
          `${path} can't be written in "${row.slug}": nobody writes the paths it rejects, and nobody who syncs it gets them.`,
          `It matches "${reject}" in the workspace's rejected paths (${where}). Keep it out of the workspace; to stop sync sending it, list it in .fontegoignore.`,
          { path, pattern: reject },
        );
      }
      if (role === "admin") return;
      const guarded = reject ?? hit(protectedPaths, path, symlink);
      const told = guarded ? undefined : hit(instructions, path, symlink);
      if (guarded || told) {
        const why = guarded ? `It matches "${guarded}" (${where}).` : `It is one of the workspace's instructions for agents (fontego workspace info ${row.slug}).`;
        throw new ApiError(
          422,
          "path_protected",
          `Only an admin of "${row.slug}" can ${how === "write" ? "write" : "delete or move"} ${path}: it is a protected path.`,
          `${why} ${instead}`,
          { path, pattern: (guarded ?? told)! },
        );
      }
    };
  }

  /** Whether sync should leave a file out: nobody gets a rejected file on their machine, nor a link to one. */
  hidden(row: WorkspaceRow): (path: string, mode?: string) => boolean {
    const rejected = this.of(row, "rejected").patterns;
    return (path, mode) => rejected.some((p) => matchPath(p, path) || (mode === "120000" && patternReachesBelow(p, path)));
  }

  private save(row: WorkspaceRow, kind: PathKind, patterns: string[]) {
    this.db.query(`UPDATE workspaces SET ${COLUMN[kind]} = ? WHERE id = ?`).run(JSON.stringify(patterns), row.id);
    row[COLUMN[kind]] = JSON.stringify(patterns);
  }
}
