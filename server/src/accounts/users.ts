// People with an account on this server. For now a server admin creates them; invitations and passwords come next.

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

  list(): UserRow[] {
    return this.db.query("SELECT * FROM users ORDER BY email").all() as UserRow[];
  }

  count(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  }
}
