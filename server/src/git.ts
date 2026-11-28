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
}

/** A clean environment: no user or system git config, no prompts, literal pathspecs, stable output. */
function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_LITERAL_PATHSPECS = "1";
  env.LC_ALL = "C";
  return env;
}

export async function git(args: string[], opts: GitOptions = {}): Promise<GitResult> {
  const env = { ...baseEnv(), ...(opts.env ?? {}) };
  if (opts.gitDir) env.GIT_DIR = opts.gitDir;
  const input = typeof opts.input === "string" ? new TextEncoder().encode(opts.input) : opts.input;
  const proc = Bun.spawn(["git", ...args], {
    env,
    stdin: input ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const ok = opts.ok ?? [0];
  if (!ok.includes(code)) {
    throw new GitError(`git ${args[0]} failed (${code}): ${stderr.trim()}`, code, stderr);
  }
  return { code, stdout: new Uint8Array(stdout), stderr };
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
