import { normalizePath, PathError, type IgnoreMatch, type IgnoreRules, type SkippedFile } from "@fontego/core";
import { ApiError } from "../../errors.ts";
import { checkWrite } from "../../files/changes.ts";
import type { Policy } from "../../policy.ts";
import type { PathGuard } from "../paths.ts";
import { ZipEntryError } from "../zip.ts";

/** Files an import left out, one entry per path. */
export class Skipped {
  private readonly byPath = new Map<string, SkippedFile>();

  add(path: string, code: string, message: string, hint?: string) {
    const known = this.byPath.get(path);
    if (known) known.versions = (known.versions ?? 1) + 1;
    else this.byPath.set(path, { path, code, message, ...(hint ? { hint } : {}) });
  }

  list(history: boolean): SkippedFile[] {
    return [...this.byPath.values()].map((s) => (history ? { ...s, versions: s.versions ?? 1 } : (({ versions: _, ...rest }) => rest)(s)));
  }
}

export const ignoredBy = (m: IgnoreMatch) => (m.source === "built-in" ? `the built-in rule ${m.pattern}` : `${m.pattern} in ${m.source}${m.line ? ` (line ${m.line})` : ""}`);

/** One file a source offers, read only when its turn comes. */
export interface Candidate {
  path: string;
  mode: string;
  size: number;
  read: () => Promise<Uint8Array>;
}

/** The checks one file goes through; its bytes if it comes in, or null with the reason noted. */
export class ImportChecker {
  constructor(
    private readonly rules: IgnoreRules,
    private readonly guard: PathGuard,
    private readonly policy: Policy,
    private readonly skipped: Skipped,
  ) {}

  async check(c: Candidate): Promise<{ path: string; bytes: Uint8Array } | null> {
    let path: string;
    try {
      path = normalizePath(c.path);
    } catch (e) {
      if (e instanceof PathError) return this.skip(c.path, e.code, e.message, e.hint);
      throw e;
    }
    await this.rules.prepare(path);
    const m = this.rules.match(path, false);
    if (m.ignored) return this.skip(m.folder ? `${m.folder}/` : path, "ignored", `Ignored by ${ignoredBy(m)}.`);
    if (c.mode === "160000") return this.skip(path, "submodule", `${path} is a Git submodule; its files are in another repository.`, "Import that repository on its own.");
    if (c.size > this.policy.maxFileBytes) {
      return this.skip(path, "file_too_large", `${path} is ${c.size} bytes; the limit is ${this.policy.maxFileBytes}.`, "Keep large binaries out of the workspace, or ask the server admin to raise maxFileBytes.");
    }
    let bytes: Uint8Array;
    try {
      bytes = await c.read();
    } catch (e) {
      if (e instanceof ZipEntryError) return this.skip(path, e.code, e.message);
      throw e;
    }
    try {
      checkWrite(path, bytes, c.mode, this.policy, this.guard);
    } catch (e) {
      if (e instanceof ApiError) return this.skip(path, e.code, e.message, e.hint);
      throw e;
    }
    return { path, bytes };
  }

  async checkAll(candidates: Candidate[]) {
    const files: Array<{ path: string; bytes: Uint8Array; mode: string }> = [];
    for (const c of candidates) {
      const ok = await this.check(c);
      if (ok) files.push({ ...ok, mode: c.mode });
    }
    return dropClashes(files, this.skipped);
  }

  private skip(path: string, code: string, message: string, hint?: string): null {
    this.skipped.add(path, code, message, hint);
    return null;
  }
}

/** A file and a folder with the same name can't both be in a workspace; the file stays out. */
function dropClashes(files: Array<{ path: string; bytes: Uint8Array; mode: string }>, skipped: Skipped) {
  const folders = new Set<string>();
  for (const f of files) {
    const parts = f.path.split("/");
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/"));
  }
  return files.filter((f) => {
    if (!folders.has(f.path)) return true;
    skipped.add(f.path, "exists", `${f.path} is both a file and a folder in the source; the folder came in.`);
    return false;
  });
}
