// A Git repository to import from (import.ts): cloned bare into a temporary folder and never checked out, so nothing
// in it runs. fontego-server, run by whoever has the machine, may name any URL or a local path; through the API it
// must be an http(s) URL (gitUrlProblem), so a server admin can't read the server's own disk with it.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, GitError, gitText, ObjectReader, splitNul } from "../git.ts";

/** Why a URL can't be imported through the API, or null. */
export function gitUrlProblem(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "it is not a URL";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "only https:// (or http://) URLs can be imported through the API";
  return null;
}

/** A URL without the user and password it may carry, for messages and the commit. */
export const redactUrl = (text: string) => text.replace(/(\/\/)[^/@\s]+@/g, "$1***@");

export interface TipFile {
  path: string;
  mode: string;
  hash: string;
  size: number;
  /** "blob", or "commit" for a submodule */
  type: string;
}

export class GitSource {
  private constructor(
    readonly dir: string,
    /** The branch imported, refs/heads/... */
    readonly ref: string,
    /** Its last commit, or null for an empty repository */
    readonly tip: string | null,
    readonly objects: ObjectReader,
    private readonly tmp: string,
  ) {}

  /** Clones one branch (default: the repository's own), without tags; throws GitError with what git said. */
  static async clone(url: string, branch?: string): Promise<GitSource> {
    const tmp = await mkdtemp(join(tmpdir(), "fontego-import-"));
    const dir = join(tmp, "source.git");
    try {
      await git([
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "http.lowSpeedLimit=1000",
        "-c",
        "http.lowSpeedTime=60",
        "clone",
        "--bare",
        "--quiet",
        "--no-tags",
        "--single-branch",
        ...(branch ? ["--branch", branch] : []),
        "--",
        url,
        dir,
      ]);
      const ref = (await gitText(["symbolic-ref", "HEAD"], { gitDir: dir })).trim();
      const r = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { gitDir: dir, ok: [0, 1, 128] });
      const tip = r.code === 0 ? new TextDecoder().decode(r.stdout).trim() : null;
      return new GitSource(dir, ref, tip, new ObjectReader(dir), tmp);
    } catch (e) {
      await rm(tmp, { recursive: true, force: true });
      if (e instanceof GitError) throw new GitError(redactUrl(e.stderr.trim() || e.message), e.exitCode, "");
      throw e;
    }
  }

  get branch(): string {
    return this.ref.replace(/^refs\/heads\//, "");
  }

  /** Every file of the last commit. */
  async files(): Promise<TipFile[]> {
    if (!this.tip) return [];
    const out = await gitText(["ls-tree", "-r", "-z", "-l", this.tip], { gitDir: this.dir });
    return splitNul(out).map((rec) => {
      const tab = rec.indexOf("\t");
      const [mode = "", type = "", hash = "", size = "-"] = rec.slice(0, tab).split(/ +/);
      return { path: rec.slice(tab + 1), mode, type, hash, size: size === "-" ? 0 : Number(size) };
    });
  }

  async commitCount(): Promise<number> {
    if (!this.tip) return 0;
    return Number((await gitText(["rev-list", "--count", this.tip], { gitDir: this.dir })).trim());
  }

  async close() {
    this.objects.close();
    await rm(this.tmp, { recursive: true, force: true });
  }
}
