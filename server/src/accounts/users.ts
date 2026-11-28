// People with an account on this server. A server admin invites them (accounts.ts); each sets their own password.

import type { Database } from "bun:sqlite";
import { EMAIL } from "@fontego/core";
import { now } from "../db/database.ts";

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
}

export class Users {
  constructor(private readonly db: Database) {}

  create(email: string, name: string, isAdmin = false): UserRow {
    const clean = email.trim();
    if (!EMAIL.test(clean)) throw new Error(`"${email}" is not an email address.`);
    this.db.query("INSERT INTO users (email, name, is_admin, created_at) VALUES (?, ?, ?, ?)").run(clean, name, isAdmin ? 1 : 0, now());
    return this.byEmail(clean)!;
  }

  byEmail(email: string): UserRow | null {
    return (this.db.query("SELECT * FROM users WHERE email = ?").get(email.trim()) as UserRow | null) ?? null;
  }

  byId(id: number): UserRow | null {
    return (this.db.query("SELECT * FROM users WHERE id = ?").get(id) as UserRow | null) ?? null;
  }

  setPassword(id: number, hash: string) {
    this.db.query("UPDATE users SET password_hash = ?, password_set_at = ? WHERE id = ?").run(hash, now(), id);
  }

  setName(id: number, name: string) {
    this.db.query("UPDATE users SET name = ? WHERE id = ?").run(name, id);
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

  count(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  }
}
