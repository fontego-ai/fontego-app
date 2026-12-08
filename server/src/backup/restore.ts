// `fontego-server restore DIR`: a backup (manifest.ts) back into a data folder, with the server stopped.
//
// - Without options, everything, into an empty data folder (a new install, another machine): it is built in
//   <data>/.restore-partial and moved into place at the end, so a restore cut short leaves no data folder that looks
//   whole, and the next one starts afresh.
// - With --database, only gate.db (an update that went wrong, going back to the version before): the one there is set
//   aside, never deleted, and only if every repository is exactly as the backup has it, since a database that doesn't
//   match its repositories would name commits they don't have, or miss workspaces they do.
//
// Every file of the backup is checked (its size and SHA-256) before anything is written.

import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Config } from "../config.ts";
import { ApiError } from "../errors.ts";
import { openStorage } from "../storage/storage.ts";
import { checkFiles, claimFolder, DATABASE_FILE, openBackup, syncToDisk, type BackupManifest } from "./manifest.ts";

/** Where a full restore is built, inside the data folder (in a container its own volume, whose parent can't be written) */
const STAGING = ".restore-partial";
/** What an empty data folder may still hold: a file system's own folder, and a restore that stopped */
const EMPTY_ANYWAY = new Set(["lost+found", STAGING]);

export interface RestoreReport {
  from: string;
  dataDir: string;
  manifest: BackupManifest;
  /** Only the database was put back */
  database: boolean;
  /** Where the database that was there went (--database), or null */
  setAside: string | null;
  seconds: number;
}

export async function restore(config: Config, from: string, opts: { database?: boolean } = {}): Promise<RestoreReport> {
  const started = Date.now();
  const source = resolve(from);
  const data = resolve(config.dataDir);
  const manifest = openBackup(source);
  const setAside = opts.database ? await restoreDatabase(config, source, data, manifest) : (await restoreAll(config, source, data, manifest), null);
  return { from: source, dataDir: data, manifest, database: !!opts.database, setAside, seconds: (Date.now() - started) / 1000 };
}

async function restoreAll(config: Config, source: string, data: string, m: BackupManifest) {
  const there = existsSync(data) ? readdirSync(data).filter((n) => !EMPTY_ANYWAY.has(n)) : [];
  if (there.length) {
    throw new ApiError(
      409,
      "data_dir_not_empty",
      `The data folder ${data} isn't empty (${there.slice(0, 5).join(", ")}${there.length > 5 ? ", ..." : ""}): a backup is restored whole only into an empty one.`,
      "Stop the server and move that folder aside, or give another one (FONTEGO_DATA_DIR). To put back only the database, add --database.",
    );
  }
  await checkFiles(source, m);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const staging = join(data, STAGING);
  if (!claimFolder(staging)) throw new ApiError(409, "restore_running", `Another fontego-server is restoring into ${data} right now.`, "Wait for it to finish.");
  try {
    const db = join(staging, DATABASE_FILE);
    copyDatabase(join(source, m.database.file), db, m);
    const store = openStorage(config, staging);
    for (const w of m.workspaces) {
      const refs = await store.fromBundle(w.slug, w.bundle ? join(source, w.bundle) : null);
      const changed = refsDiffer(w.refs, refs);
      if (changed.length) {
        throw new ApiError(422, "backup_damaged", `The repository of ${w.slug} came back with other refs than the backup says: ${changed.join("; ")}.`, "Nothing was restored. Use another backup.");
      }
    }
    // Into place: the repositories, then the database
    if (existsSync(join(staging, "repos"))) renameSync(join(staging, "repos"), join(data, "repos"));
    renameSync(db, join(data, DATABASE_FILE));
    rmSync(staging, { recursive: true, force: true });
    syncToDisk(data);
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}

async function restoreDatabase(config: Config, source: string, data: string, m: BackupManifest): Promise<string | null> {
  if (!existsSync(data)) {
    throw new ApiError(
      404,
      "no_data_dir",
      `There is no data folder at ${data}: --database puts back only the database, next to the repositories that are there.`,
      "To restore everything into a new data folder, leave --database out.",
    );
  }
  const current = join(data, DATABASE_FILE);
  if (existsSync(current)) notInUse(current);

  // The repositories must be exactly as the backup has them
  const store = openStorage(config, data);
  const problems: string[] = [];
  for (const w of m.workspaces) {
    if (!(await store.exists(w.slug))) problems.push(`${w.slug} has no repository`);
    else {
      const changed = refsDiffer(w.refs, await store.refs(w.slug));
      if (changed.length) problems.push(`${w.slug}: ${changed.join(", ")}`);
    }
  }
  const known = new Set([...m.workspaces.map((w) => w.slug), ...m.unfinished]);
  for (const slug of await store.list()) if (!known.has(slug)) problems.push(`${slug} was created after the backup`);
  if (problems.length) {
    throw new ApiError(
      409,
      "refs_changed",
      `The repositories changed since the backup (${problems.join("; ")}): its database wouldn't match them.`,
      "Nothing was changed. Restore the whole backup into an empty data folder instead (leave --database out), or use a newer backup.",
      { problems },
    );
  }
  await checkFiles(source, { ...m, workspaces: [] });

  // The backup's database next to the one there, then the one there aside, then the backup's in its place
  const incoming = `${current}.restoring`;
  rmSync(incoming, { force: true });
  copyDatabase(join(source, m.database.file), incoming, m);
  let aside: string | null = null;
  if (existsSync(current)) {
    aside = `${current}.before-restore-${new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}`;
    renameSync(current, aside);
    // A -wal or -shm left by a server that stopped short belongs to that database: they go with it
    for (const tail of ["-wal", "-shm"]) if (existsSync(current + tail)) renameSync(current + tail, aside + tail);
  }
  renameSync(incoming, current);
  syncToDisk(data);
  return aside;
}

/** Copies the backup's database, only the server's user's, and checks it is the one the manifest describes. */
function copyDatabase(from: string, to: string, m: BackupManifest) {
  copyFileSync(from, to);
  chmodSync(to, 0o600);
  syncToDisk(to);
  const db = new Database(to, { readonly: true });
  try {
    const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
    if (user_version !== m.schema) {
      throw new ApiError(422, "backup_damaged", `The backup's database is at schema version ${user_version}, and its manifest says ${m.schema}.`, "Nothing was restored. Use another backup.");
    }
  } finally {
    db.close();
  }
}

/**
 * Whether a server (or anything else) has the database open: while one does, SQLite keeps a lock on it that an
 * exclusive transaction can't take.
 */
export function databaseInUse(path: string): boolean {
  const db = new Database(path, { readwrite: true, create: false });
  try {
    db.run("PRAGMA busy_timeout = 0");
    db.run("PRAGMA locking_mode = EXCLUSIVE");
    db.run("BEGIN EXCLUSIVE");
    db.run("COMMIT");
    return false;
  } catch (e) {
    if (/locked|busy/i.test((e as Error).message)) return true;
    throw e;
  } finally {
    db.close();
  }
}

/** Putting another database under a running server would break both. */
function notInUse(path: string) {
  if (databaseInUse(path)) {
    throw new ApiError(
      409,
      "server_running",
      `${path} is in use: a server, or another fontego-server, has it open.`,
      "Stop the server first (docker compose stop server, or systemctl stop for its unit), then run the restore again.",
    );
  }
}

/** How a repository's refs differ from the backup's, ref by ref; none when they are the same. */
function refsDiffer(expected: Record<string, string>, actual: Record<string, string>): string[] {
  const out: string[] = [];
  const short = (id: string | undefined) => id?.slice(0, 10) ?? "none";
  for (const ref of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (expected[ref] !== actual[ref]) out.push(`${ref} is ${short(actual[ref])}, the backup's ${short(expected[ref])}`);
  }
  return out.sort();
}

export function restoreText(r: RestoreReport): string {
  const m = r.manifest;
  const made = `made ${m.createdAt.slice(0, 16).replace("T", " ")} UTC by fontego-server ${m.version}`;
  if (r.database) {
    return [
      `The database of ${r.from} (${made}, schema ${m.schema}) is back in ${r.dataDir}.`,
      r.setAside ? `The one that was there is now ${r.setAside}: delete it once the server works.` : "There was none there before.",
      "Start the server with the version you want to run.",
    ].join("\n");
  }
  const n = m.workspaces.length;
  return [
    `Restored ${r.from} (${made}) into ${r.dataDir}: the database (schema ${m.schema}) and ${n} workspace${n === 1 ? "" : "s"}.`,
    "Start the server: it brings an older database up to date, and logs the changes written after the database was copied.",
    "The config and the secrets were never in the backup: bring this deployment's own (its config file, FONTEGO_* variables, mail password).",
  ].join("\n");
}
