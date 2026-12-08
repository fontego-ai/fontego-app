// `fontego-server backup DIR`: a whole backup of a server's data while it runs (manifest.ts says what one holds). It
// is written to DIR.partial and renamed to DIR once its manifest is on the disk, so a backup cut short never looks
// whole. It never opens the database to change it, never holds a repository in memory, and runs beside the server in
// its own process, so the server keeps answering: SQLite's VACUUM INTO only reads (in WAL mode, writers go on), and
// each bundle is git's own pack-objects with no delta search and one thread (storage/git-disk.ts).

import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { VERSION, type Config } from "../config.ts";
import { SCHEMA_VERSION } from "../db/database.ts";
import { freeBytes } from "../disk.ts";
import { ApiError } from "../errors.ts";
import { openStorage } from "../storage/storage.ts";
import {
  BACKUP_FORMAT,
  bundlePath,
  claimFolder,
  DATABASE_FILE,
  leftBehind,
  MANIFEST_FILE,
  manifestOf,
  PARTIAL,
  releaseFolder,
  sha256File,
  syncToDisk,
  writePrivate,
  type BackupManifest,
  type BackupWorkspace,
} from "./manifest.ts";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

export interface BackupOptions {
  /** Touch the config's [backups] stamp once the backup is whole, so doctor knows backups run */
  stamp?: boolean;
  /** Keep this many backups in DIR's folder, this one included, and remove the older ones */
  keep?: number;
  /** Tests: runs once the database is copied, before the repositories are */
  afterDatabase?: () => Promise<void>;
}

export interface BackupReport {
  dir: string;
  manifest: BackupManifest;
  seconds: number;
  /** The file touched for doctor, or null */
  stamp: string | null;
  /** Older backups (and ones left half-written) removed by --keep */
  removed: string[];
}

/** Whether `path` is `folder` or inside it. */
export function within(path: string, folder: string): boolean {
  const r = relative(folder, path);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

/** An error writing the backup, with what to do about it. */
function cantWrite(where: string, e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  const code = (e as NodeJS.ErrnoException).code ?? "";
  const hint =
    code === "ENOSPC"
      ? "The disk ran out of room; nothing was left behind. Free some, or back up to a bigger disk."
      : ["EACCES", "EPERM", "EROFS"].includes(code)
        ? "Give a folder the server's user can write. In Docker, one inside the volume mounted at /backups: fontego-server backup /backups/NAME."
        : ["EBUSY", "EXDEV"].includes(code)
          ? "Give a folder that doesn't exist yet, inside the folder for backups: fontego-server backup /backups/NAME."
          : undefined;
  return new ApiError(500, "backup_failed", `Can't write the backup in ${where}: ${(e as Error).message}`, hint);
}

const human = (bytes: number) =>
  bytes >= GIB ? `${(bytes / GIB).toFixed(1)} GiB` : bytes >= MIB ? `${(bytes / MIB).toFixed(1)} MiB` : `${Math.max(1, Math.round(bytes / 1024))} KiB`;

export async function backup(config: Config, target: string, opts: BackupOptions = {}): Promise<BackupReport> {
  const started = Date.now();
  const dir = resolve(target);
  const data = resolve(config.dataDir);
  const source = join(data, DATABASE_FILE);

  // Everything that can be said before writing anything
  if (opts.stamp && !config.backups) {
    throw new ApiError(
      400,
      "no_stamp",
      "--stamp touches the file the config declares for backups, and it declares none.",
      "Declare it: FONTEGO_BACKUP_STAMP=PATH, or stamp = PATH in [backups] of the config file. doctor then checks how old it is.",
    );
  }
  if (opts.keep !== undefined && !(Number.isInteger(opts.keep) && opts.keep >= 1)) {
    throw new ApiError(400, "invalid_keep", "--keep takes how many backups to keep, this one included: 1 or more.", "For example --keep 7.");
  }
  if (within(dir, data)) {
    throw new ApiError(
      400,
      "backup_inside_data",
      `${dir} is inside the data folder (${data}): a backup there is lost with it, and a restore needs that folder empty.`,
      "Back up to another folder, best on another disk. In Docker, the volume mounted at /backups: fontego-server backup /backups/NAME.",
    );
  }
  if (!existsSync(source)) {
    throw new ApiError(404, "no_database", `There is no database in ${data}: nothing to back up.`, "Check FONTEGO_DATA_DIR (or dataDir in the config file): it must be the server's data folder.");
  }
  if (existsSync(dir) && (!statSync(dir).isDirectory() || readdirSync(dir).length > 0)) {
    throw new ApiError(409, "backup_target_not_empty", `${dir} is already there and isn't an empty folder.`, "Give a new folder for each backup, for example one named after the date: fontego-server backup /backups/$(date +%Y%m%d-%H%M%S).");
  }

  const partial = dir + PARTIAL;
  try {
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
    if (!claimFolder(partial)) {
      throw new ApiError(409, "backup_running", `Another fontego-server is writing a backup in ${partial} right now.`, "Wait for it to finish, or give another folder.");
    }
  } catch (e) {
    throw cantWrite(dirname(dir), e);
  }

  try {
    const store = openStorage(config, data);
    await checkRoom(partial, data, source, store);

    // The database first: what it names is then in the repositories, which are copied after it.
    const createdAt = new Date().toISOString();
    const copy = join(partial, DATABASE_FILE);
    const schema = copyDatabase(source, copy);
    const database = { file: DATABASE_FILE, bytes: statSync(copy).size, sha256: await sha256File(copy) } as const;
    const { published, unfinished } = workspacesIn(copy);
    await opts.afterDatabase?.();

    // Then every workspace's repository, as it is when its turn comes
    mkdirSync(join(partial, "workspaces"), { mode: 0o700 });
    const workspaces: BackupWorkspace[] = [];
    for (const slug of published) {
      if (!(await store.exists(slug))) {
        throw new ApiError(
          409,
          "workspace_gone",
          `The database has the workspace ${slug}, but there is no repository for it: it was deleted while the backup ran, or it is missing.`,
          "Run the backup again. If it stops here again, see the storage check of fontego-server doctor.",
        );
      }
      const file = join(partial, bundlePath(slug));
      const refs = await store.bundle(slug, file);
      if (!refs) {
        workspaces.push({ slug, bundle: null, bytes: 0, sha256: null, refs: {} });
        continue;
      }
      chmodSync(file, 0o600);
      syncToDisk(file);
      workspaces.push({ slug, bundle: bundlePath(slug), bytes: statSync(file).size, sha256: await sha256File(file), refs });
    }

    // Last, the manifest: from here on the backup is whole
    const manifest: BackupManifest = { format: BACKUP_FORMAT, createdAt, finishedAt: new Date().toISOString(), version: VERSION, schema, database, workspaces, unfinished };
    writePrivate(join(partial, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    syncToDisk(join(partial, "workspaces"));
    syncToDisk(partial);
    renameSync(partial, dir);
    releaseFolder(dir);
    syncToDisk(dirname(dir));

    let stamp: string | null = null;
    if (opts.stamp && config.backups) {
      stamp = config.backups.stamp;
      mkdirSync(dirname(stamp), { recursive: true });
      writePrivate(stamp, `${manifest.finishedAt} ${dir}\n`);
    }
    const removed = opts.keep ? prune(dirname(dir), opts.keep, dir) : [];
    return { dir, manifest, seconds: (Date.now() - started) / 1000, stamp, removed };
  } catch (e) {
    rmSync(partial, { recursive: true, force: true });
    throw cantWrite(partial, e);
  }
}

/**
 * Stops before writing when the backup wouldn't fit: it takes about what the database and the repositories take. On
 * the data folder's own disk it also leaves 1 GiB, so the server can still write while it runs.
 */
async function checkRoom(partial: string, data: string, database: string, store: ReturnType<typeof openStorage>) {
  let need = statSync(database).size;
  for (const slug of await store.list()) need += await store.size(slug);
  need = Math.ceil(need * 1.05) + 64 * MIB;
  const free = freeBytes(partial);
  if (free === null) return;
  const sameDisk = statSync(partial).dev === statSync(data).dev;
  const keep = sameDisk ? GIB : 0;
  if (free - need < keep) {
    throw new ApiError(
      507,
      "no_room",
      `The backup needs about ${human(need)}${sameDisk ? `, and 1 GiB more for the server on the same disk` : ""}; there are ${human(free)} free there.`,
      sameDisk
        ? "Back up to another disk (in Docker, mount one at /backups), or free some room. Nothing was written."
        : "Free some room, or back up to a bigger disk. Nothing was written.",
    );
  }
}

/**
 * The database, copied while the server runs: VACUUM INTO reads it in one transaction and writes a whole, compact copy.
 * Read-only: a backup never migrates nor changes the database. Its schema version.
 */
function copyDatabase(source: string, copy: string): number {
  const db = new Database(source, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    const { user_version: schema } = db.query("PRAGMA user_version").get() as { user_version: number };
    if (schema > SCHEMA_VERSION) {
      throw new ApiError(
        500,
        "schema_too_new",
        `${source} is at schema version ${schema}, made by a newer fontego-server; this one (${VERSION}) knows up to version ${SCHEMA_VERSION}.`,
        "Back it up with the fontego-server that runs on it.",
      );
    }
    db.query("VACUUM INTO ?").run(copy);
    chmodSync(copy, 0o600);
    syncToDisk(copy);
    return schema;
  } finally {
    db.close();
  }
}

/** The workspaces the copied database has: those to back up, and creations that weren't done (no repository goes). */
function workspacesIn(copy: string): { published: string[]; unfinished: string[] } {
  const db = new Database(copy, { readonly: true });
  try {
    // A database from before creations were reserved has no `creating`: every workspace there is done
    const columns = (db.query("PRAGMA table_info(workspaces)").all() as Array<{ name: string }>).map((c) => c.name);
    const rows = db.query(`SELECT slug, ${columns.includes("creating") ? "creating" : "NULL"} AS creating FROM workspaces ORDER BY slug`).all() as Array<{
      slug: string;
      creating: string | null;
    }>;
    return { published: rows.filter((r) => !r.creating).map((r) => r.slug), unfinished: rows.filter((r) => r.creating).map((r) => r.slug) };
  } finally {
    db.close();
  }
}

/**
 * --keep: of the whole backups in `folder` (the folders with a manifest of a backup), keeps the newest `keep`, `newest`
 * among them, and removes the rest, with the ones a backup that stopped left half-written there. Nothing else in the
 * folder is touched.
 */
function prune(folder: string, keep: number, newest: string): string[] {
  const backups: Array<{ path: string; at: string }> = [];
  const gone: string[] = [];
  for (const e of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, e.name);
    if (!e.isDirectory() || path === newest) continue;
    if (e.name.endsWith(PARTIAL)) {
      if (leftBehind(path)) gone.push(path);
      continue;
    }
    const m = manifestOf(path);
    if (m) backups.push({ path, at: m.createdAt });
  }
  backups.sort((a, b) => b.at.localeCompare(a.at));
  gone.push(...backups.slice(keep - 1).map((b) => b.path));
  for (const path of gone) rmSync(path, { recursive: true, force: true });
  return gone.sort();
}

export function backupText(r: BackupReport): string {
  const m = r.manifest;
  const bytes = m.workspaces.reduce((n, w) => n + w.bytes, 0);
  const lines = [
    `Backup in ${r.dir}: the database (schema ${m.schema}, ${human(m.database.bytes)}) and ${m.workspaces.length} workspace${m.workspaces.length === 1 ? "" : "s"}` +
      `${m.workspaces.length ? ` (${human(bytes)})` : ""}, in ${r.seconds < 10 ? r.seconds.toFixed(1) : Math.round(r.seconds)} s.`,
  ];
  if (m.unfinished.length) lines.push(`Creations that weren't done, kept as interrupted: ${m.unfinished.join(", ")}.`);
  if (r.stamp) lines.push(`Stamped ${r.stamp}, which doctor checks.`);
  if (r.removed.length) lines.push(`Removed ${r.removed.length} older: ${r.removed.join(", ")}.`);
  lines.push("It holds every account's data and the hashes of its secrets: keep it as safe as the server, and take a copy off this machine.");
  return lines.join("\n");
}
