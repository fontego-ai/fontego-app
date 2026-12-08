// The only place that runs the git binary. Plumbing only, on bare repositories, never on a working tree.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ZERO_OID = "0000000000000000000000000000000000000000";

export class GitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(message);
  }
}

export interface GitResult {
  code: number;
  stdout: Uint8Array;
  stderr: string;
}

export interface GitOptions {
  gitDir?: string;
  input?: Uint8Array | string;
  env?: Record<string, string>;
  /** Exit codes that are not errors (default [0]) */
  ok?: number[];
  /** Nothing of the server's own network setup or home folder (OUTSIDE_ENV): for what someone outside asked */
  isolated?: boolean;
  /**
   * Stops it: git runs in a process group of its own, and the whole group goes, since `git repack` leaves the
   * `pack-objects` it started running (and writing into the repository) when only it is killed. The call then throws.
   */
  signal?: AbortSignal;
}

/**
 * What an `isolated` git never takes from the server's environment (an import through the API, for someone outside):
 * a proxy, which would resolve the host again and undo its pin to the addresses checked (git-source.ts); and the
 * home folder's files and the SSH agent, such as curl's .netrc, whose credentials would go to any host that matches.
 */
const OUTSIDE_ENV = /^(https?_proxy|all_proxy|no_proxy|HOME|XDG_CONFIG_HOME|CURL_HOME|NETRC|SSH_.*)$/i;

/** A clean environment: no user or system git config, no prompts, literal pathspecs, stable output. */
function baseEnv(isolated = false): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("GIT_") && !(isolated && OUTSIDE_ENV.test(k))) env[k] = v;
  }
  // A home with nothing in it
  if (isolated) env.HOME = "/nonexistent";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_LITERAL_PATHSPECS = "1";
  env.LC_ALL = "C";
  return env;
}

export async function git(args: string[], opts: GitOptions = {}): Promise<GitResult> {
  const env = { ...baseEnv(opts.isolated), ...(opts.env ?? {}) };
  if (opts.gitDir) env.GIT_DIR = opts.gitDir;
  const input = typeof opts.input === "string" ? new TextEncoder().encode(opts.input) : opts.input;
  const signal = opts.signal;
  signal?.throwIfAborted();
  const proc = Bun.spawn(["git", ...args], {
    env,
    stdin: input ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // Its own process group, so that stopping it stops what it started too
    ...(signal ? { detached: true } : {}),
  });
  const stop = () => {
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      proc.kill();
    }
  };
  signal?.addEventListener("abort", stop, { once: true });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).finally(() => signal?.removeEventListener("abort", stop));
  if (signal?.aborted) {
    // git itself has gone; what it started may still be cleaning up its temporary files
    await groupGone(proc.pid);
    signal.throwIfAborted();
  }
  const ok = opts.ok ?? [0];
  if (!ok.includes(code)) {
    throw new GitError(`git ${command(args)} failed (${code}): ${stderr.trim()}`, code, stderr);
  }
  return { code, stdout: new Uint8Array(stdout), stderr };
}

/** The git command a call runs, past the options before it (`-c key=value`) */
const command = (args: string[]) => args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-c") ?? args[0];

/** Waits until no process of that group is left, at most `ms`; past that, kills what is. */
async function groupGone(group: number, ms = 5000): Promise<void> {
  const alive = () => {
    try {
      process.kill(-group, 0);
      return true;
    } catch {
      return false;
    }
  };
  const end = Date.now() + ms;
  while (alive()) {
    if (Date.now() > end) {
      try {
        process.kill(-group, "SIGKILL");
      } catch {}
      return;
    }
    await Bun.sleep(20);
  }
}

/**
 * Git's output a piece at a time, for what may be too long to hold (a whole history). Stopping early (a `break`, a
 * `return`, an error in the loop) ends the process; reading to the end checks its exit code like `git` does.
 */
export async function* gitStream(args: string[], opts: Omit<GitOptions, "input"> = {}): AsyncGenerator<Uint8Array> {
  const env = { ...baseEnv(), ...(opts.env ?? {}) };
  if (opts.gitDir) env.GIT_DIR = opts.gitDir;
  const proc = Bun.spawn(["git", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const stderr = new Response(proc.stderr).text();
  const reader = proc.stdout.getReader();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.length) yield value;
    }
    finished = true;
  } finally {
    if (!finished) {
      proc.kill();
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
  const code = await proc.exited;
  const ok = opts.ok ?? [0];
  if (!ok.includes(code)) {
    const err = await stderr;
    throw new GitError(`git ${args[0]} failed (${code}): ${err.trim()}`, code, err);
  }
}

export async function gitText(args: string[], opts: GitOptions = {}): Promise<string> {
  const r = await git(args, opts);
  return new TextDecoder().decode(r.stdout);
}

/** Splits NUL-terminated output, dropping the empty tail. */
export function splitNul(text: string): string[] {
  const parts = text.split("\0");
  if (parts.length && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/**
 * Three-way merge of text with `git merge-file`. Returns the merged bytes, or clean=false when the same lines
 * changed on both sides.
 */
export async function mergeText(
  base: Uint8Array,
  ours: Uint8Array,
  theirs: Uint8Array,
): Promise<{ clean: boolean; bytes: Uint8Array }> {
  const dir = await mkdtemp(join(tmpdir(), "fontego-merge-"));
  try {
    const [b, o, t] = [join(dir, "base"), join(dir, "ours"), join(dir, "theirs")];
    await Promise.all([writeFile(b, base), writeFile(o, ours), writeFile(t, theirs)]);
    // Exit code = number of conflicts (capped at 127); negative/128+ = error.
    const r = await git(["merge-file", "-p", "-L", "current", "-L", "base", "-L", "incoming", o, b, t], {
      ok: Array.from({ length: 128 }, (_, i) => i),
    });
    return { clean: r.code === 0, bytes: r.stdout };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * A long-lived `git cat-file --batch-command` on one repository, to read many objects without starting a process for
 * each (an import checks every version of every file). One call at a time; close it when done.
 */
export class ObjectReader {
  private readonly proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  private readonly reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> };
  private buf: Uint8Array = new Uint8Array(0);
  private queue: Promise<unknown> = Promise.resolve();

  constructor(gitDir: string) {
    const env = { ...baseEnv(), GIT_DIR: gitDir };
    this.proc = Bun.spawn(["git", "cat-file", "--batch-command"], { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.reader = this.proc.stdout.getReader();
  }

  /** The type and size of an object, or null if the repository doesn't have it. */
  info(hash: string): Promise<{ type: string; size: number } | null> {
    return this.serial(async () => {
      return this.ask(`info ${hash}`);
    });
  }

  /** An object's bytes; throws if the repository doesn't have it. */
  read(hash: string): Promise<Uint8Array> {
    return this.serial(async () => {
      const header = await this.ask(`contents ${hash}`);
      if (!header) throw new GitError(`git cat-file: ${hash} is missing`, 128, "");
      const bytes = await this.take(header.size + 1); // the content, then a newline
      return bytes.slice(0, header.size);
    });
  }

  close() {
    try {
      this.proc.stdin.end();
    } catch {}
    this.proc.kill();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  private async ask(command: string): Promise<{ type: string; size: number } | null> {
    if (!/^(info|contents) [0-9a-f]{40,64}$/.test(command)) throw new GitError(`git cat-file: bad object name in "${command}"`, 128, "");
    this.proc.stdin.write(`${command}\n`);
    this.proc.stdin.flush();
    const line = await this.line();
    // "<hash> <type> <size>", or "<hash> missing"
    const [, type = "", size = ""] = line.split(" ");
    if (type === "missing" || !size) return null;
    return { type, size: Number(size) };
  }

  private async fill(): Promise<void> {
    const { value, done } = await this.reader.read();
    if (done || !value) throw new GitError("git cat-file stopped", 128, "");
    const next = new Uint8Array(this.buf.length + value.length);
    next.set(this.buf);
    next.set(value, this.buf.length);
    this.buf = next;
  }

  private async line(): Promise<string> {
    for (;;) {
      const nl = this.buf.indexOf(10);
      if (nl >= 0) {
        const text = new TextDecoder().decode(this.buf.subarray(0, nl));
        this.buf = this.buf.subarray(nl + 1);
        return text;
      }
      await this.fill();
    }
  }

  /** The next n bytes, copied once into their own array (a file can be large). */
  private async take(n: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let have = Math.min(this.buf.length, n);
    out.set(this.buf.subarray(0, have));
    this.buf = this.buf.subarray(have);
    while (have < n) {
      const { value, done } = await this.reader.read();
      if (done || !value) throw new GitError("git cat-file stopped", 128, "");
      const k = Math.min(value.length, n - have);
      out.set(value.subarray(0, k), have);
      have += k;
      if (k < value.length) this.buf = value.subarray(k);
    }
    return out;
  }
}

let signedCommitsFlag: Promise<string[]> | null = null;

/**
 * What fast-export needs to drop the signatures of signed commits: a rewritten commit can't keep its signature, and
 * newer Git (2.50 on) has a flag for it, which older versions don't know.
 */
export function stripSignedCommits(): Promise<string[]> {
  signedCommitsFlag ??= git(["fast-export", "-h"], { ok: [0, 129] }).then((r) =>
    (new TextDecoder().decode(r.stdout) + r.stderr).includes("--signed-commits") ? ["--signed-commits=strip"] : [],
  );
  return signedCommitsFlag;
}
