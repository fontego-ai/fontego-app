// How much room is left on the disk that holds a folder: for packing a repository, taking paths out of a history,
// backups, doctor and fontego admin storage, measured one way everywhere.

import { statfsSync } from "node:fs";

/**
 * Free bytes for this user on the disk that holds `dir`, or null when that can't be told (then nothing is refused for
 * want of room). From statfs, unless it says nothing is free: Bun's (1.3.14) says 0 on an Intel Mac whatever there is,
 * so then `df`, which every Unix has, is asked too. A disk that really is full says 0 both ways.
 */
export function freeBytes(dir: string): number | null {
  let measured: number | null = null;
  try {
    const fs = statfsSync(dir);
    const free = fs.bavail * fs.bsize;
    if (Number.isFinite(free) && free > 0) return free;
    if (Number.isFinite(free) && free === 0) measured = 0;
  } catch {}
  return freeFromDf(dir) ?? measured;
}

function freeFromDf(dir: string): number | null {
  if (process.platform === "win32") return null;
  try {
    // POSIX output (-P), in KiB (-k), in the C locale: one line per disk, never wrapped
    const r = Bun.spawnSync(["df", "-P", "-k", dir], { stdout: "pipe", stderr: "ignore", env: { ...process.env, LC_ALL: "C" } });
    return r.exitCode === 0 ? parseDf(r.stdout.toString()) : null;
  } catch {
    return null;
  }
}

/**
 * The free bytes in what `df -P -k DIR` prints: its last line's Available column, the one before the capacity ("42%").
 * Read from there because the disk's name, first, may have spaces.
 */
export function parseDf(text: string): number | null {
  const line = text.trim().split("\n").at(-1) ?? "";
  const cols = line.trim().split(/\s+/);
  const capacity = cols.findIndex((c, i) => i >= 4 && /^\d+%$/.test(c));
  if (capacity < 0) return null;
  const kib = Number(cols[capacity - 1]);
  return Number.isSafeInteger(kib) && kib >= 0 ? kib * 1024 : null;
}
