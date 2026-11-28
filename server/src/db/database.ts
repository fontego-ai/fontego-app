// The gate's own data, in SQLite: people, tokens, workspaces, members and the logs. Never file content (that lives
// in Git). Each area of the server keeps its queries next to its code; this file opens the database and brings it up
// to date.

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { MIGRATIONS } from "./migrations.ts";

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true });
  // Only the server's user may read it: it holds the hashes of every secret, and the SMTP password if an admin set one.
  // SQLite gives the -wal and -shm files the database file's permissions; ones left by an older version are fixed too.
  for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
  const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
  for (let v = user_version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.run(MIGRATIONS[v]!);
      db.run(`PRAGMA user_version = ${v + 1}`);
    })();
  }
  return db;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const now = () => new Date().toISOString();
