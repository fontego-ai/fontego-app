// People with an account on this server. A server admin invites them (accounts.ts); each sets their own password.

import type { Database } from "bun:sqlite";
import { EMAIL, type FirstAdmin } from "@fontego/core";
import { now } from "../db/database.ts";
import { nextId } from "../db/ids.ts";

export interface UserRow {
  id: number;
  email: string;
  name: string;
  is_admin: number;
  disabled: number;
  created_at: string;
  /** Argon2id; null until the person sets a password */
  password_hash: string | null;
  password_set_at: string | null;
  /** When they last used the API, to the minute (audit.ts moves it forward); null if never */
  last_active_at: string | null;
  /** The version of their photo (photos.ts), or null without one */
  photo: string | null;
}

/** Thrown when an address already belongs to another account. */
export class EmailTaken extends Error {}

export class Users {
  constructor(private readonly db: Database) {}

  create(email: string, name: string, isAdmin = false): UserRow {
    const clean = email.trim();
    if (!EMAIL.test(clean)) throw new Error(`"${email}" is not an email address.`);
    // Never an id someone had before, even one removed since (db/ids.ts)
    this.db
      .query(`INSERT INTO users (id, email, name, is_admin, created_at) VALUES (${nextId("users")}, ?, ?, ?, ?)`)
      .run(clean, name, isAdmin ? 1 : 0, now());
    return this.byEmail(clean)!;
  }

  byEmail(email: string): UserRow | null {
    return (this.db.query("SELECT * FROM users WHERE email = ?").get(email.trim()) as UserRow | null) ?? null;
  }

  byId(id: number): UserRow | null {
    return (this.db.query("SELECT * FROM users WHERE id = ?").get(id) as UserRow | null) ?? null;
  }

  /**
   * Someone named in a route ({person}) or a filter (?user=): their id, which never changes, or their email. Only
   * digits is an id; an email always has an @, so the two never mix.
   */
  find(ref: string): UserRow | null {
    const v = ref.trim();
    return /^\d+$/.test(v) ? this.byId(Number(v)) : this.byEmail(v);
  }

  setPassword(id: number, hash: string) {
    this.db.query("UPDATE users SET password_hash = ?, password_set_at = ? WHERE id = ?").run(hash, now(), id);
  }

  setName(id: number, name: string) {
    this.db.query("UPDATE users SET name = ? WHERE id = ?").run(name, id);
  }

  /** The address they sign in with. Throws EmailTaken if another account has it (whatever its capitals). */
  setEmail(id: number, email: string) {
    const clean = email.trim();
    if (!EMAIL.test(clean)) throw new Error(`"${email}" is not an email address.`);
    try {
      this.db.query("UPDATE users SET email = ? WHERE id = ?").run(clean, id);
    } catch (e) {
      if ((e as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") throw new EmailTaken(clean);
      throw e;
    }
  }

  setAdmin(id: number, admin: boolean) {
    this.db.query("UPDATE users SET is_admin = ? WHERE id = ?").run(admin ? 1 : 0, id);
  }

  /** Deletes the account: its sessions, tokens, links and memberships go with it. The history keeps the name. */
  remove(id: number) {
    this.db.query("DELETE FROM users WHERE id = ?").run(id);
  }

  setDisabled(id: number, disabled: boolean) {
    this.db.query("UPDATE users SET disabled = ? WHERE id = ?").run(disabled ? 1 : 0, id);
  }

  /** Server admins who can still sign in. */
  countActiveAdmins(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND disabled = 0").get() as { n: number }).n;
  }

  list(): UserRow[] {
    return this.db.query("SELECT * FROM users ORDER BY email").all() as UserRow[];
  }

  /** Runs several changes as one: all of them, or none. */
  atomically<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  count(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  }

  /** Whether anyone has chosen a password, so someone can sign in. */
  anyPassword(): boolean {
    return (this.db.query("SELECT EXISTS (SELECT 1 FROM users WHERE password_hash IS NOT NULL) AS yes").get() as { yes: number }).yes === 1;
  }

  /**
   * Why nobody can sign in yet, while that is so (core's FirstAdmin): no account at all, or one that has never chosen a
   * password. Null ever after, which takes one query that stops at the first account with a password.
   */
  firstAdmin(): FirstAdmin | null {
    if (this.anyPassword()) return null;
    return this.count() === 0 ? "missing" : "waiting";
  }
}
