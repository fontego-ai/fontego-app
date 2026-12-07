// A database from before a migration comes up to date with what it had, and the new tables keep to their rules.

import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { openDatabase, SCHEMA_VERSION } from "../src/db/database.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { tempDir } from "./helpers.ts";

const dir = tempDir();
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A database as a server from before migration `upTo` (its index) left it. */
function olderDatabase(name: string, upTo: number): string {
  const path = join(dir, name);
  const db = new Database(path, { create: true });
  for (let v = 0; v < upTo; v++) {
    db.run(MIGRATIONS[v]!);
    db.run(`PRAGMA user_version = ${v + 1}`);
  }
  db.close();
  return path;
}

describe("folder descriptions and preferences", () => {
  const at = MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE folder_descriptions"));

  test("a database from before them comes up to date, with everything it had", () => {
    expect(at).toBeGreaterThan(0);
    const path = olderDatabase("before-folders.db", at);
    const old = new Database(path);
    old.run("INSERT INTO users (id, email, name, is_admin, created_at) VALUES (1, 'ana@example.org', 'Ana', 1, '2026-11-01T00:00:00.000Z')");
    old.run("INSERT INTO workspaces (id, slug, name, category, created_at) VALUES (1, 'notes', 'Notes', 'Internal', '2026-11-01T00:00:00.000Z')");
    old.run("INSERT INTO members (workspace_id, user_id, role) VALUES (1, 1, 'admin')");
    old.run("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('displayName', '\"Crumb\"', '2026-11-01T00:00:00.000Z', 1)");
    old.close();

    const db = openDatabase(path);
    try {
      expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
      expect(db.query("SELECT slug, name, category FROM workspaces").all()).toEqual([{ slug: "notes", name: "Notes", category: "Internal" }]);
      expect(db.query("SELECT role FROM members").all()).toEqual([{ role: "admin" }]);
      expect(db.query("SELECT value FROM settings").all()).toEqual([{ value: '"Crumb"' }]);
      expect(db.query("SELECT COUNT(*) AS n FROM folder_descriptions").get()).toEqual({ n: 0 });
      expect(db.query("SELECT COUNT(*) AS n FROM preferences").get()).toEqual({ n: 0 });

      // Their rows go with their workspace and their person
      db.run("INSERT INTO folder_descriptions (workspace_id, path, description, updated_at, updated_by) VALUES (1, 'clients', 'One per client', 'now', 1)");
      db.run("INSERT INTO preferences (user_id, key, value, updated_at) VALUES (1, 'pinned', '[\"notes\"]', 'now')");
      expect(() => db.run("INSERT INTO folder_descriptions (workspace_id, path, description, updated_at) VALUES (1, 'clients', 'Again', 'now')")).toThrow();
      expect(() => db.run("INSERT INTO preferences (user_id, key, value, updated_at) VALUES (2, 'pinned', '[]', 'now')")).toThrow();
      db.run("DELETE FROM users WHERE id = 1");
      expect(db.query("SELECT updated_by FROM folder_descriptions").all()).toEqual([{ updated_by: null }]);
      expect(db.query("SELECT COUNT(*) AS n FROM preferences").get()).toEqual({ n: 0 });
      db.run("DELETE FROM workspaces WHERE id = 1");
      expect(db.query("SELECT COUNT(*) AS n FROM folder_descriptions").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});

describe("a workspace's icon and tags", () => {
  const at = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN icon"));

  test("a database from before them keeps its workspaces, with no icon and no tags, and the server reads them", async () => {
    expect(at).toBeGreaterThan(0);
    const path = olderDatabase("before-icons.db", at);
    const old = new Database(path);
    old.run("INSERT INTO workspaces (id, slug, name, description, category, created_at) VALUES (1, 'notes', 'Notes', 'Ours', 'Internal', '2026-11-01T00:00:00.000Z')");
    old.close();

    const db = openDatabase(path);
    try {
      expect(db.query("SELECT slug, name, description, category, icon, tags FROM workspaces").all()).toEqual([
        { slug: "notes", name: "Notes", description: "Ours", category: "Internal", icon: null, tags: "[]" },
      ]);
      // A new one, written as the server writes it, and one left without tags as old rows are
      db.run("INSERT INTO workspaces (slug, name, created_at, icon, tags) VALUES ('acme', 'Acme', 'now', 'scales', '[\"legal\"]')");
      db.run("INSERT INTO workspaces (slug, name, created_at) VALUES ('plain', 'Plain', 'now')");
      expect(db.query("SELECT slug, icon, tags FROM workspaces ORDER BY slug").all()).toEqual([
        { slug: "acme", icon: "scales", tags: '["legal"]' },
        { slug: "notes", icon: null, tags: "[]" },
        { slug: "plain", icon: null, tags: "[]" },
      ]);
    } finally {
      db.close();
    }
  });
});

describe("conversations between agents", () => {
  const at = MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE conversation_reads"));

  test("a database with the shared sessions of before loses them, keeps everything else, and never gives an id twice", () => {
    expect(at).toBeGreaterThan(0);
    const path = olderDatabase("before-agent-conversations.db", at);
    const old = new Database(path);
    old.run("PRAGMA foreign_keys = ON");
    old.run("INSERT INTO users (id, email, name, is_admin, created_at) VALUES (1, 'ana@example.org', 'Ana', 1, '2026-11-01T00:00:00.000Z')");
    old.run("INSERT INTO workspaces (id, slug, name, created_at) VALUES (1, 'notes', 'Notes', '2026-11-01T00:00:00.000Z')");
    old.run("INSERT INTO members (workspace_id, user_id, role) VALUES (1, 1, 'admin')");
    old.run(
      "INSERT INTO conversations (id, workspace_id, user_id, key, status, entry_count, created_at, updated_at) VALUES (7, 1, 1, 'session-1', 'working', 1, 'now', 'now')",
    );
    old.run("INSERT INTO conversation_entries (conversation_id, seq, at, kind, text) VALUES (7, 1, 'now', 'person', 'hello')");
    old.run("INSERT INTO conversation_messages (conversation_id, user_id, text, created_at) VALUES (7, 1, 'hi', 'now')");
    old.close();

    const db = openDatabase(path);
    try {
      expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
      expect(db.query("SELECT slug FROM workspaces").all()).toEqual([{ slug: "notes" }]);
      expect(db.query("SELECT role FROM members").all()).toEqual([{ role: "admin" }]);
      expect(db.query("SELECT COUNT(*) AS n FROM conversations").get()).toEqual({ n: 0 });
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'conversation_entries'").all()).toEqual([]);
      expect(db.query("SELECT name, last FROM ids WHERE name LIKE 'conversation%'").all()).toEqual([{ name: "conversations", last: 7 }]);
      db.run("INSERT INTO conversations (id, workspace_id, title, user_id, created_at, updated_at) VALUES (8, 1, 'Prices', 1, 'now', 'now')");
      db.run("INSERT INTO conversation_messages (conversation_id, seq, user_id, text, created_at) VALUES (8, 1, 1, 'hello', 'now')");
      expect(db.query("SELECT last FROM ids WHERE name = 'conversations'").get()).toEqual({ last: 8 });
      // A person who goes leaves their messages without a name; their workspace takes everything with it
      db.run("DELETE FROM users WHERE id = 1");
      expect(db.query("SELECT user_id FROM conversation_messages").all()).toEqual([{ user_id: null }]);
      db.run("DELETE FROM workspaces WHERE id = 1");
      expect(db.query("SELECT COUNT(*) AS n FROM conversation_messages").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});
