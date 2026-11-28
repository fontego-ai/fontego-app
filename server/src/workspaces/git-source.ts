// A Git repository to import from (import.ts): cloned bare into a temporary folder and never checked out, so nothing
// in it runs. fontego-server, run by whoever has the machine, may name any URL or a local path; through the API it
// must be an http(s) URL (gitUrlProblem), so a server admin can't read the server's own disk with it.

import { isIP } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "../errors.ts";
import { git, GitError, gitStream, gitText, ObjectReader, splitNul } from "../git.ts";
import { isPrivateAddress, lookupAll } from "../network.ts";

/** Why a URL can't be imported through the API, or null. */
export function gitUrlProblem(url: string): string | null {
  // A backslash, a space or a control character is read one way by URL here and another by git's curl: in
  // http://8.8.8.8\@127.0.0.1/ URL sees the public host and curl the loopback one (2026-11-28)
  if (/[\\\s\u0000-\u001f\u007f]/.test(url)) return "it has a backslash, a space or a control character";
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "it is not a URL";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "only https:// (or http://) URLs can be imported through the API";
  return null;
}

/**
 * The URL git gets for an import through the API: as URL writes it out (gitUrlProblem passed), so the host git
 * connects to is the very one publicHost checked and pinned, whatever else the string held.
 */
export const canonicalGitUrl = (url: string) => new URL(url).href;

/**
 * For an import through the API: checks that the URL's host is on the public internet, and returns how to pin it
 * (`http.curloptResolve`), so git connects to the very addresses checked and DNS can't swap them afterwards.
 * Throws an ApiError when the host can't be resolved or any of its addresses is private.
 */
export async function publicHost(url: string, lookupHost: (host: string) => Promise<string[]> = lookupAll): Promise<string[]> {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = await lookupHost(host);
    } catch {
      throw new ApiError(422, "unknown_host", `${host} doesn't resolve from this server.`);
    }
  }
  if (!addresses.length) throw new ApiError(422, "unknown_host", `${host} doesn't resolve from this server.`);
  const inside = addresses.find(isPrivateAddress);
  if (inside) {
    throw new ApiError(
      422,
      "private_address",
      `${host} is on a private network (${inside}); imports through the API only reach the public internet.`,
      "From the server itself it works: fontego-server workspace create SLUG --git URL. Or set [import] privateNetworks = true in the config.",
    );
  }
  return [`${u.hostname}:${port}:${addresses.map((a) => (isIP(a) === 6 ? `[${a}]` : a)).join(",")}`];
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

  /**
   * Clones one branch (default: the repository's own), without tags; throws GitError with what git said. `pin`, for
   * imports through the API, holds the addresses checked by publicHost: git connects only to them and follows no
   * redirect, which could lead anywhere. `outside` (through the API): nothing of the server's proxy, home folder or
   * SSH agent.
   */
  static async clone(url: string, branch?: string, pin?: string[], outside = !!pin): Promise<GitSource> {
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
        ...(pin ? ["-c", "http.followRedirects=false", ...pin.flatMap((p) => ["-c", `http.curloptResolve=${p}`])] : []),
        "clone",
        "--bare",
        "--quiet",
        "--no-tags",
        "--single-branch",
        ...(branch ? ["--branch", branch] : []),
        "--",
        url,
        dir,
      ], { isolated: outside });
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

  /** The first `max` bytes of a blob, without reading the rest (a rules file counts only for its first MiB) */
  async readStart(hash: string, max: number): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of gitStream(["cat-file", "blob", hash], { gitDir: this.dir })) {
      parts.push(chunk);
      size += chunk.length;
      if (size >= max) break;
    }
    return Buffer.concat(parts).subarray(0, max);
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
