import type { IgnoreRules } from "@fontego/core";
import { readFileSync } from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { ApiError } from "../../errors.ts";
import type { Policy } from "../../policy.ts";
import { readZip, ZipError } from "../zip.ts";
import { ignoredBy, type Candidate, type Skipped } from "./checks.ts";

/**
 * A folder on this machine, walked without following symlinks and without going into folders the rules ignore.
 * `own` names top-level entries that belong to the source itself (a template's .fontego), left out without a word.
 */
export async function folderCandidates(root: string, rules: IgnoreRules, skipped: Skipped, own: readonly string[] = []): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const walk = async (dir: string) => {
    const entries = (await readdir(join(root, dir), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (!dir && own.includes(e.name)) continue;
      const abs = join(root, rel);
      if (e.isDirectory()) {
        const m = rules.match(rel, true);
        if (m.ignored) {
          skipped.add(`${rel}/`, "ignored", `Ignored by ${ignoredBy(m)}.`);
          continue;
        }
        await rules.enter(rel);
        await walk(rel);
      } else if (e.isSymbolicLink()) {
        out.push({ path: rel, mode: "120000", size: 0, read: async () => new TextEncoder().encode(await readlink(abs)) });
      } else if (e.isFile()) {
        const st = await lstat(abs);
        out.push({ path: rel, mode: st.mode & 0o111 ? "100755" : "100644", size: st.size, read: async () => new Uint8Array(await readFile(abs)) });
      } else {
        skipped.add(rel, "not_a_file", `${rel} is not a file, a folder or a symlink.`);
      }
    }
  };
  await walk("");
  return out;
}

/** Zips made on macOS carry this folder of resource forks: never content. */
const MAC_ZIP_JUNK = /^__MACOSX(\/|$)/;

export function zipCandidates(path: string, policy: Policy): { candidates: Candidate[]; read: (p: string) => Promise<string | null> } {
  let entries;
  try {
    entries = readZip(new Uint8Array(readFileSync(path)));
  } catch (e) {
    if (e instanceof ZipError) throw new ApiError(422, "invalid_zip", `${basename(path)}: ${e.message}`);
    throw e;
  }
  entries = entries.filter((e) => !MAC_ZIP_JUNK.test(e.path));
  // A zip of a folder usually holds that folder: its files come in at the top.
  const top = entries[0]?.path.split("/")[0];
  const strip = top && entries.every((e) => e.path.startsWith(`${top}/`)) ? top.length + 1 : 0;
  const candidates = entries.map((e) => ({ path: e.path.slice(strip), mode: e.mode, size: e.size, read: async () => e.read(policy.maxFileBytes) }));
  const byPath = new Map(candidates.map((c) => [c.path, c]));
  return {
    candidates,
    read: async (p) => {
      const c = byPath.get(p);
      return c ? new TextDecoder().decode(await c.read()) : null;
    },
  };
}
