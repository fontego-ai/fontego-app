// The gate's own data, in SQLite: people, tokens, workspaces, members and the logs. Never file content (that lives
// in Git). Each area of the server keeps its queries next to its code; this file opens the database and brings it up
// to date.

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { VERSION } from "../config.ts";
import { ApiError } from "../errors.ts";
import { MIGRATIONS } from "./migrations.ts";

/** The schema version this server brings a database to: one per migration. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * A database a newer fontego-server has upgraded. This one stops rather than run on tables it doesn't know, and
 * leaves the file as it found it.
 */
export function schemaTooNew(path: string, version: number): ApiError {
  return new ApiError(
    500,
    "schema_too_new",
    `${path} is at schema version ${version}, made by a newer fontego-server; this one (${VERSION}) knows up to version ${SCHEMA_VERSION}, so it won't open it.`,
    "Run the newer fontego-server again. To go back to this version, restore the backup taken before the upgrade with this one: fontego-server restore DIR --database while nothing has been written since, else the whole backup into an empty data folder.",
  );
}

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true });
  // Only the server's user may read it: it holds the hashes of every secret, and the SMTP password if an admin set one.
  // SQLite gives the -wal and -shm files the database file's permissions; ones left by an older version are fixed too.
  for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
  db.run("PRAGMA busy_timeout = 5000");
  const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
  // Checked before anything is written.
  if (user_version > SCHEMA_VERSION) {
    db.close();
    throw schemaTooNew(path, user_version);
  }
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  for (let v = user_version; v < SCHEMA_VERSION; v++) {
    db.transaction(() => {
      db.run(MIGRATIONS[v]!);
      db.run(`PRAGMA user_version = ${v + 1}`);
    })();
  }
  return db;
}

/** The schema version of an open database. */
export const schemaVersion = (db: Database) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const sha256Bytes = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
export const now = () => new Date().toISOString();
