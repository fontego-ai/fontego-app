// A Git repository to import from (import.ts): cloned bare into a temporary folder and never checked out, so nothing
// in it runs. fontego-server, run by whoever has the machine, may name any URL or a local path; through the API it
// must be an http(s) URL (gitUrlProblem), so a server admin can't read the server's own disk with it.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "../errors.ts";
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

/** The ranges no import through the API may reach unless the config allows it: this machine, its networks, a VPN. */
const PRIVATE_V4: Array<[number, number]> = [
  [0x00000000, 8], // "this network"
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10: carrier-grade NAT, and Tailscale
  [0x7f000000, 8], // loopback
  [0xa9fe0000, 16], // link-local, and cloud metadata at 169.254.169.254
  [0xac100000, 12], // 172.16/12, Docker's networks among them
  [0xc0000000, 24], // IETF protocol assignments
  [0xc0000200, 24], // documentation
  [0xc0a80000, 16], // 192.168/16
  [0xc6120000, 15], // benchmarking
  [0xc6336400, 24], // documentation
  [0xcb007100, 24], // documentation
  [0xe0000000, 3], // multicast and reserved, up to 255.255.255.255
];

function v4Number(ip: string): number {
  return ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

function v6Groups(ip: string): number[] {
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const parse = (part: string) => (part ? part.split(":") : []).flatMap((g) => {
    if (g.includes(".")) {
      const n = v4Number(g);
      return [n >>> 16, n & 0xffff];
    }
    return [parseInt(g, 16)];
  });
  const left = parse(head);
  const right = parse(tail);
  return ip.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill(0), ...right] : left;
}

/** Whether an address belongs to this machine or a private network, so an import through the API must not reach it. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const n = v4Number(ip);
    return PRIVATE_V4.some(([base, bits]) => n >>> (32 - bits) === base >>> (32 - bits));
  }
  if (isIP(ip) !== 6) return true;
  const g = v6Groups(ip);
  const v4 = (hi: number, lo: number) => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPrivateAddress(v4(g[6]!, g[7]!)); // ::ffff:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPrivateAddress(v4(g[6]!, g[7]!)); // NAT64
  if (g.every((x) => x === 0) || (g.slice(0, 7).every((x) => x === 0) && g[7] === 1)) return true; // :: and ::1
  const first = g[0]!;
  return (
    (first & 0xfe00) === 0xfc00 || // unique local, fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local
    (first & 0xff00) === 0xff00 || // multicast
    (first === 0x2001 && g[1] === 0x0db8) || // documentation
    first === 0x0100 // discard-only, 100::/64 among others
  );
}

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

async function lookupAll(host: string): Promise<string[]> {
  return (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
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
   * redirect, which could lead anywhere.
   */
  static async clone(url: string, branch?: string, pin?: string[]): Promise<GitSource> {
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
