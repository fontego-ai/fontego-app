// What a backup is (`fontego-server backup`, backup.ts) and how one is checked before anything is restored from it
// (restore.ts). A backup is a folder:
//
//   gate.db                    the database, a hot copy (SQLite's VACUUM INTO), taken first
//   workspaces/<id>.bundle     each workspace's repository as a Git bundle, every ref with all it reaches, taken after
//   manifest.json              written last: without it the backup isn't whole
//
// The database is copied before the repositories, so it never names a commit the backup lacks; the repositories may
// have a few commits more, which the server takes in when it starts (the commit index and the change log catch up from
// Git, files/write.ts). The config and the secrets of a deployment are never in it: they are the deployment's.

import { z } from "@fontego/core";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "../config.ts";
import { SCHEMA_VERSION } from "../db/database.ts";
import { ApiError } from "../errors.ts";

/** The version of the layout above. A server reads only the formats it knows. */
export const BACKUP_FORMAT = 1;
export const MANIFEST_FILE = "manifest.json";
export const DATABASE_FILE = "gate.db";
/** A backup being written, beside the folder it will become */
export const PARTIAL = ".partial";
/** Inside a folder being written: the process writing it, so a second one waits and a dead one's is taken over */
const WRITER_FILE = ".writer";

const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);
const OBJECT_ID = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
const SLUG = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

const BackupWorkspace = z
  .object({
    slug: SLUG,
    /** Its bundle, relative to the backup's folder; null for a repository without commits */
    bundle: z.string().nullable(),
    bytes: z.number().int().nonnegative(),
    sha256: SHA256.nullable(),
    /** Every ref of its repository and the commit it pointed at */
    refs: z.record(z.string().regex(/^refs\/\S+$/), OBJECT_ID),
  })
  // Only ever the path backup writes, so a manifest from elsewhere can't point a restore outside its folder
  .refine((w) => (w.bundle === null ? w.sha256 === null && Object.keys(w.refs).length === 0 : w.bundle === bundlePath(w.slug) && w.sha256 !== null), {
    message: "a bundle must be workspaces/<id>.bundle, with its sha256 and refs; none, with neither",
  });

const BackupManifest = z.object({
  format: z.literal(BACKUP_FORMAT),
  /** When the database was copied: the moment people, roles and settings are restored to */
  createdAt: z.string(),
  /** When the last repository was copied */
  finishedAt: z.string(),
  /** The fontego-server that made it */
  version: z.string(),
  /** The database's schema version (its user_version) */
  schema: z.number().int().nonnegative(),
  database: z.object({ file: z.literal(DATABASE_FILE), bytes: z.number().int().positive(), sha256: SHA256 }),
  workspaces: z.array(BackupWorkspace),
  /** Creations that weren't done when the database was copied: they come back interrupted, with no repository */
  unfinished: z.array(SLUG),
});

export type BackupManifest = z.infer<typeof BackupManifest>;
export type BackupWorkspace = z.infer<typeof BackupWorkspace>;

export const bundlePath = (slug: string) => `workspaces/${slug}.bundle`;

/** A file's SHA-256, read a piece at a time. */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest("hex");
}

/** Makes sure what was written to a file (or the names in a folder) is on the disk, not only in the cache. */
export function syncToDisk(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Writes a file only the server's user reads, and puts it on the disk. */
export function writePrivate(path: string, text: string) {
  writeFileSync(path, text, { mode: 0o600 });
  syncToDisk(path);
}

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The process that is writing a folder, as claimFolder noted it; null when it says none. */
function writerOf(dir: string): number | null {
  try {
    return Number(readFileSync(join(dir, WRITER_FILE), "utf8").trim());
  } catch {
    return null;
  }
}

/** A folder some fontego-server was writing and left half-way: it says who wrote it, and that process is gone. */
export function leftBehind(dir: string): boolean {
  const pid = writerOf(dir);
  return pid !== null && !alive(pid);
}

/**
 * Takes a folder to write a backup or a restore into, only the server's user's: a new one, or one left half-written
 * at that same place (by a process that is gone, or that never got to say who it was), which is thrown away first.
 * False when a live process is writing it.
 */
export function claimFolder(dir: string): boolean {
  if (existsSync(dir)) {
    const pid = writerOf(dir);
    if (pid !== null && alive(pid)) return false;
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false; // another one, just now
    throw e;
  }
  writeFileSync(join(dir, WRITER_FILE), `${process.pid}\n`, { mode: 0o600 });
  return true;
}

/** The mark claimFolder leaves, taken out of a folder once it is done. */
export const releaseFolder = (dir: string) => rmSync(join(dir, WRITER_FILE), { force: true });

/** A backup's manifest, or null when the folder isn't a whole backup of a format this server reads. */
export function manifestOf(dir: string): BackupManifest | null {
  try {
    const parsed = BackupManifest.safeParse(JSON.parse(readFileSync(join(dir, MANIFEST_FILE), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Opens a backup to restore it: a whole one (with its manifest), of a format and a schema this server knows. Every file
 * is checked later, by checkFiles, before anything is touched.
 */
export function openBackup(dir: string): BackupManifest {
  let st;
  try {
    st = statSync(dir);
  } catch {
    throw new ApiError(404, "backup_not_found", `There is no backup at ${dir}.`, "Give the folder fontego-server backup wrote: it has a manifest.json.");
  }
  if (!st.isDirectory()) throw new ApiError(400, "backup_not_found", `${dir} isn't a folder.`, "Give the folder fontego-server backup wrote: it has a manifest.json.");
  const file = join(dir, MANIFEST_FILE);
  if (!existsSync(file)) {
    throw new ApiError(
      422,
      "backup_incomplete",
      `${dir} has no ${MANIFEST_FILE}: it isn't a whole backup. A backup writes it last, so one that stopped half-way has none.`,
      dir.endsWith(PARTIAL) ? "A folder ending in .partial is a backup that didn't finish: use one that did." : "Use a backup that finished: its folder has a manifest.json.",
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new ApiError(422, "backup_damaged", `${file} can't be read: ${(e as Error).message}.`, "Use another backup, or a copy of this one from elsewhere.");
  }
  const said = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const by = typeof said.version === "string" ? said.version : null;
  if (said.format !== BACKUP_FORMAT) {
    if (typeof said.format !== "number") {
      throw new ApiError(422, "backup_format_unknown", `${file} isn't the manifest of a Fontego backup.`, "Give the folder fontego-server backup wrote.");
    }
    throw new ApiError(
      422,
      "backup_format_unknown",
      `${dir} is a backup in format ${said.format}${by ? `, made by fontego-server ${by}` : ""}; this one (${VERSION}) reads format ${BACKUP_FORMAT}.`,
      by ? `Restore it with fontego-server ${by} or newer.` : "Restore it with the fontego-server that made it, or a newer one.",
    );
  }
  if (typeof said.schema === "number" && said.schema > SCHEMA_VERSION) {
    throw new ApiError(
      422,
      "schema_too_new",
      `${dir} holds a database at schema version ${said.schema}${by ? `, made by fontego-server ${by}` : ""}; this one (${VERSION}) knows up to version ${SCHEMA_VERSION}, and wouldn't run on it.`,
      by ? `Restore it with fontego-server ${by} or newer.` : "Restore it with the fontego-server that made it, or a newer one.",
    );
  }
  const parsed = BackupManifest.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new ApiError(422, "backup_damaged", `${file} doesn't say what a backup's manifest says (${issue.path.join(".") || "the whole"}: ${issue.message}).`, "Use another backup, or a copy of this one from elsewhere.");
  }
  return parsed.data;
}

/** Every file the manifest names is there, with its size and its SHA-256: nothing was cut or changed on the way. */
export async function checkFiles(dir: string, m: BackupManifest): Promise<void> {
  const files = [
    { name: m.database.file, bytes: m.database.bytes, sha256: m.database.sha256 },
    ...m.workspaces.filter((w) => w.bundle).map((w) => ({ name: w.bundle!, bytes: w.bytes, sha256: w.sha256! })),
  ];
  const problems: string[] = [];
  for (const f of files) {
    const path = join(dir, f.name);
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      problems.push(`${f.name} is missing`);
      continue;
    }
    if (size !== f.bytes) problems.push(`${f.name} has ${size} bytes, not ${f.bytes}`);
    else if ((await sha256File(path)) !== f.sha256) problems.push(`${f.name} isn't what was written (its SHA-256 differs)`);
  }
  if (problems.length) {
    throw new ApiError(
      422,
      "backup_damaged",
      `${dir} is damaged: ${problems.join("; ")}.`,
      "Nothing was restored. Use another backup, or a copy of this one from elsewhere (where it was taken off the machine).",
      { problems },
    );
  }
}
