// fontego-server backup and restore (server/src/backup/): a backup taken while people write, restored into an empty
// folder, gives back the same people, workspaces, history and refs; --database puts back only the database, and only
// when the repositories are as the backup has them; and a backup that isn't whole, is damaged, or comes from a newer
// version is refused before anything is written. restore.test.ts checks what each role may do after a restore.

import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backup } from "../src/backup/backup.ts";
import { MANIFEST_FILE } from "../src/backup/manifest.ts";
import { databaseInUse, restore } from "../src/backup/restore.ts";
import { loadConfig, VERSION, type Config } from "../src/config.ts";
import { SCHEMA_VERSION } from "../src/db/database.ts";
import { ApiError } from "../src/errors.ts";
import { runDoctor } from "../src/install/doctor.ts";
import { buildContext } from "../src/server.ts";
import { GitDiskStore } from "../src/storage/git-disk.ts";
import { serveDir, signedIn, startTestServer, tempDir, type TestServer } from "./helpers.ts";

const MAIN = join(import.meta.dir, "../src/main.ts");
const dirs: string[] = [];
const dir = (prefix = "fontego-backup-test-") => {
  const d = tempDir(prefix);
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const configFor = (dataDir: string, env: Record<string, string> = {}): Config => loadConfig({ FONTEGO_DATA_DIR: dataDir, ...env });

/** The error a promise fails with, as the API's code, message and hint. */
async function failure(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error("it didn't fail");
}

const put = (s: Pick<TestServer, "call">, token: string, ws: string, path: string, content: string) => s.call(token, "PUT", `/v1/workspaces/${ws}/files/${path}`, { content });

/** Waits for something the server does in the background after it starts. */
async function until(what: () => boolean | Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

describe("a backup while people write", () => {
  test("restored into an empty folder: the same people, workspaces, history and refs, and what was written meanwhile", async () => {
    const s = startTestServer();
    const admin = s.adminToken;
    const ana = s.person("ana@example.org", "Ana");
    expect((await s.call(admin, "POST", "/v1/workspaces", { slug: "handbook", template: "demo" })).status).toBe(201);
    expect((await s.call(admin, "POST", "/v1/workspaces", { slug: "notes" })).status).toBe(201);
    expect((await s.call(admin, "POST", "/v1/workspaces", { slug: "empty" })).status).toBe(201);
    expect((await s.call(admin, "POST", "/v1/workspaces", { slug: "old" })).status).toBe(201);
    expect((await put(s, admin, "old", "keep.md", "kept\n")).status).toBe(201);
    expect((await s.call(admin, "PUT", "/v1/admin/workspaces/old/archived")).status).toBe(200);
    expect((await s.call(admin, "PUT", "/v1/workspaces/notes/members/ana@example.org", { role: "editor" })).status).toBe(200);
    const before = (await put(s, ana.token, "notes", "before.md", "before the backup\n")).data.commit as string;
    // A creation that never finished: the backup keeps it as an interrupted one, with no repository
    expect(s.ctx.workspaces.reserve("half", {})).not.toBeNull();

    // People keep writing all through the backup, and once right after the database is copied
    let writing = true;
    const written: string[] = [];
    const writer = (async () => {
      for (let i = 0; writing; i++) {
        const r = await put(s, ana.token, "notes", `during/${i}.md`, `written while the backup ran, ${i}\n`);
        if (r.status !== 201) throw new Error(`a write failed during the backup: ${JSON.stringify(r.data)}`);
        written.push(r.data.commit);
      }
    })();
    let between = "";
    const target = join(dir(), "today");
    const report = await backup(s.ctx.config, target, {
      afterDatabase: async () => {
        between = (await put(s, ana.token, "notes", "between.md", "after the database, before the repositories\n")).data.commit;
      },
    });
    writing = false;
    await writer;
    expect(written.length).toBeGreaterThan(0);
    const last = (await s.call(admin, "GET", "/v1/workspaces/notes")).data.head as string;

    // The backup: whole, renamed into place, only the server's user's
    const m = report.manifest;
    expect(report.dir).toBe(target);
    expect(existsSync(`${target}.partial`)).toBe(false);
    expect(readdirSync(target).sort()).toEqual(["gate.db", "manifest.json", "workspaces"]);
    expect(statSync(target).mode & 0o777).toBe(0o700);
    for (const f of ["gate.db", "manifest.json", "workspaces/notes.bundle"]) expect(statSync(join(target, f)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(target, MANIFEST_FILE), "utf8"))).toEqual(m);
    expect(m).toMatchObject({ format: 1, version: VERSION, schema: SCHEMA_VERSION, unfinished: ["half"] });
    expect(m.workspaces.map((w) => w.slug)).toEqual(["empty", "handbook", "notes", "old"]);
    expect(m.workspaces.find((w) => w.slug === "empty")).toEqual({ slug: "empty", bundle: null, bytes: 0, sha256: null, refs: {} });
    const notes = m.workspaces.find((w) => w.slug === "notes")!;
    expect(notes.bundle).toBe("workspaces/notes.bundle");
    expect(notes.bytes).toBe(statSync(join(target, notes.bundle!)).size);
    // The repositories were copied after the database: what was written in between is there
    const bundled = notes.refs["refs/heads/main"]!;
    expect(await s.ctx.repos.isAncestor("notes", between, bundled)).toBe(true);
    expect(await s.ctx.repos.isAncestor("notes", bundled, last)).toBe(true);
    const handbookHead = (await s.call(admin, "GET", "/v1/workspaces/handbook")).data.head;
    expect(m.workspaces.find((w) => w.slug === "handbook")!.refs).toEqual({ "refs/heads/main": handbookHead });
    // The database is as it was before that write: it doesn't log it
    const copy = new Database(join(target, "gate.db"), { readonly: true });
    expect(copy.query("SELECT 1 FROM changes WHERE workspace = 'notes' AND commit_id = ?").get(between)).toBeNull();
    expect(copy.query("SELECT 1 FROM changes WHERE workspace = 'notes' AND commit_id = ?").get(before)).not.toBeNull();
    copy.close();
    s.stop();

    // Restored into an empty folder, and served
    const data = join(dir(), "data");
    const restored = await restore(configFor(data), target);
    expect(restored).toMatchObject({ dataDir: data, database: false, setAside: null });
    expect(readdirSync(data).sort()).toEqual(["gate.db", "repos"]);
    expect(statSync(join(data, "gate.db")).mode & 0o777).toBe(0o600);
    const r = serveDir(data);
    try {
      const mine = async (token: string) => Object.fromEntries((await r.call(token, "GET", "/v1/workspaces")).data.workspaces.map((w: any) => [w.slug, w.role]));
      expect(await mine(ana.token)).toEqual({ notes: "editor" });
      expect(Object.keys(await mine(admin)).sort()).toEqual(["empty", "handbook", "notes"]);
      // Every workspace's refs as the backup has them, and its history
      const store = new GitDiskStore(join(data, "repos"));
      expect((await store.list()).sort()).toEqual(["empty", "handbook", "notes", "old"]);
      for (const w of m.workspaces) expect(await store.refs(w.slug)).toEqual(w.refs);
      const history = (await r.call(admin, "GET", "/v1/workspaces/notes/history?limit=500")).data.commits.map((c: any) => c.commit);
      expect(history).toContain(before);
      expect(history).toContain(between);
      expect(history[0]).toBe(bundled);
      expect((await r.call(ana.token, "GET", "/v1/workspaces/notes/files/between.md")).data).toBe("after the database, before the repositories\n");
      expect((await r.call(admin, "GET", "/v1/workspaces/handbook/files/knowledge/pricing.md")).status).toBe(200);
      expect((await r.call(admin, "PUT", "/v1/workspaces/old/files/more.md", { content: "x\n" })).data.error.code).toBe("archived");
      // What was written after the database was copied: the change log takes it from the commit's ids at start, and
      // the activity names Ana for it
      await until(() => r.ctx.audit.hasChange("notes", between));
      await until(async () => !(await r.call(admin, "GET", "/v1/activity?limit=1")).data.indexing);
      const activity = (await r.call(admin, "GET", "/v1/activity?workspace=notes&limit=200")).data.commits;
      expect(activity.find((c: any) => c.commit === between)?.by?.user?.email).toBe("ana@example.org");
      // The interrupted creation can be made again
      expect(r.ctx.workspaces.unfinished().map((w) => [w.slug, w.running])).toEqual([["half", false]]);
      expect((await r.call(admin, "POST", "/v1/workspaces", { slug: "half" })).status).toBe(201);
      // And the server writes on as before
      expect((await put(r, ana.token, "notes", "after.md", "after the restore\n")).status).toBe(201);
      const report = await runDoctor({ ...r.ctx.config, publicUrl: r.url });
      expect(Object.fromEntries(report.checks.map((c) => [c.check, c.status]))).toMatchObject({ "data folder": "ok", database: "ok", storage: "ok" });
    } finally {
      r.stop();
    }
  }, 30_000);
});

/**
 * Stops a server of this process and waits until its database is free, as when its process ends: a connection closed
 * while statements it made are still around lets go of the file once they are collected.
 */
async function stopped(s: { stop(): void; ctx: { config: Config } }) {
  s.stop();
  await until(() => {
    Bun.gc(true);
    return !databaseInUse(join(s.ctx.config.dataDir, "gate.db"));
  });
}

/** A server on a data folder the test keeps, with two workspaces with history, and a backup of it. */
async function backedUp() {
  const data = dir("fontego-backup-data-");
  const s = serveDir(data);
  const admin = s.ctx.users.create("admin@example.org", "Admin", true);
  const token = signedIn(s.ctx, admin.id);
  for (const slug of ["notes", "plans"]) {
    expect((await s.call(token, "POST", "/v1/workspaces", { slug })).status).toBe(201);
    expect((await put(s, token, slug, "a.md", `${slug}\n`)).status).toBe(201);
  }
  const target = join(dir(), "b");
  const { manifest } = await backup(s.ctx.config, target);
  return { s, token, data, target, manifest };
}

describe("restore --database", () => {
  test("puts back only the database when every repository is as the backup has it, and sets the one there aside", async () => {
    const { s, token, data, target, manifest } = await backedUp();
    // After the backup, only the database changes: an account and a member
    s.ctx.users.create("late@example.org", "Late");
    expect((await s.call(token, "PUT", "/v1/workspaces/notes/members/late@example.org", { role: "reader" })).status).toBe(200);
    await stopped(s);
    const db = join(data, "gate.db");
    const was = readFileSync(db);

    const r = await restore(configFor(data), target, { database: true });
    expect(r.setAside).toMatch(/gate\.db\.before-restore-\d{8}-\d{6}$/);
    expect(readFileSync(r.setAside!)).toEqual(was);
    expect(statSync(db).mode & 0o777).toBe(0o600);
    const ctx = buildContext(configFor(data));
    try {
      expect(ctx.users.byEmail("late@example.org")).toBeNull();
      expect(ctx.workspaces.listAll().map((w) => w.slug)).toEqual(manifest.workspaces.map((w) => w.slug));
    } finally {
      ctx.db.close();
    }
  });

  test("refuses when a repository moved or a workspace came after the backup, and changes nothing", async () => {
    const { s, token, data: moved, target } = await backedUp();
    expect((await put(s, token, "notes", "b.md", "after the backup\n")).status).toBe(201);
    await stopped(s);
    const before = readFileSync(join(moved, "gate.db"));
    const e = await failure(restore(configFor(moved), target, { database: true }));
    expect(e.code).toBe("refs_changed");
    expect(e.message).toContain("notes: refs/heads/main is ");
    expect(e.hint).toContain("leave --database out");
    expect(readFileSync(join(moved, "gate.db"))).toEqual(before);
    expect(readdirSync(moved).filter((n) => n.includes("before-restore") || n.includes("restoring"))).toEqual([]);

    const again = await backedUp();
    expect((await again.s.call(again.token, "POST", "/v1/workspaces", { slug: "newer" })).status).toBe(201);
    await stopped(again.s);
    expect((await failure(restore(configFor(again.data), again.target, { database: true }))).message).toContain("newer was created after the backup");
  });

  test("refuses while a server has the database open", async () => {
    const { s, target } = await backedUp();
    const e = await failure(restore(s.ctx.config, target, { database: true }));
    expect(e.code).toBe("server_running");
    expect(e.hint).toContain("Stop the server first");
    expect(s.ctx.users.byEmail("admin@example.org")).not.toBeNull();
    s.stop();
  });
});

describe("what restore refuses, before writing anything", () => {
  test("a backup that isn't whole, of an unknown format, from a newer schema, or damaged; and a data folder in use", async () => {
    const { s, target, manifest } = await backedUp();
    s.stop();
    const copyOf = (change: (dir: string) => void) => {
      const d = join(dir(), "copy");
      cpSync(target, d, { recursive: true });
      change(d);
      return d;
    };
    const writeManifest = (d: string, m: unknown) => writeFileSync(join(d, MANIFEST_FILE), JSON.stringify(m));
    const data = join(dir(), "data");
    const refused = async (from: string, code: string, hint?: string) => {
      const e = await failure(restore(configFor(data), from));
      expect(e.code).toBe(code);
      if (hint) expect(e.hint).toContain(hint);
      expect(existsSync(data)).toBe(false);
      return e;
    };

    await refused(copyOf((d) => rmSync(join(d, MANIFEST_FILE))), "backup_incomplete", "a backup that finished");
    await refused(copyOf((d) => writeManifest(d, { ...manifest, format: 2, version: "9.0.0" })), "backup_format_unknown", "fontego-server 9.0.0 or newer");
    const newer = await refused(copyOf((d) => writeManifest(d, { ...manifest, schema: SCHEMA_VERSION + 1, version: "9.0.0" })), "schema_too_new", "fontego-server 9.0.0 or newer");
    expect(newer.message).toContain(`schema version ${SCHEMA_VERSION + 1}`);
    const damaged = await refused(
      copyOf((d) => {
        const file = join(d, "workspaces/notes.bundle");
        const bytes = readFileSync(file);
        bytes[bytes.length - 30]! ^= 0xff;
        writeFileSync(file, bytes);
      }),
      "backup_damaged",
    );
    expect(damaged.message).toContain("workspaces/notes.bundle isn't what was written");
    await refused(copyOf((d) => rmSync(join(d, "gate.db"))), "backup_damaged");
    // A manifest can't point a restore outside its folder
    await refused(copyOf((d) => writeManifest(d, { ...manifest, workspaces: [{ ...manifest.workspaces[0]!, bundle: "../../elsewhere.bundle" }] })), "backup_damaged");

    // Into a data folder with something in it: refused, and what is there stays
    mkdirSync(data, { mode: 0o700 });
    writeFileSync(join(data, "gate.db"), "x");
    const e = await failure(restore(configFor(data), target));
    expect(e.code).toBe("data_dir_not_empty");
    expect(e.hint).toContain("add --database");
    expect(readFileSync(join(data, "gate.db"), "utf8")).toBe("x");
  });

  test("a restore that stops half-way leaves no data folder that looks whole, and the next one starts afresh", async () => {
    const { s, target, manifest } = await backedUp();
    s.stop();
    // A repository the bundle doesn't give: its refs say another commit
    const wrong = join(dir(), "wrong");
    cpSync(target, wrong, { recursive: true });
    const m = { ...manifest, workspaces: manifest.workspaces.map((w) => (w.slug === "plans" ? { ...w, refs: { "refs/heads/main": "0".repeat(40) } } : w)) };
    writeFileSync(join(wrong, MANIFEST_FILE), JSON.stringify(m));
    const data = join(dir(), "data");
    expect((await failure(restore(configFor(data), wrong))).code).toBe("backup_damaged");
    expect(readdirSync(data)).toEqual([]);
    // One a crash left behind (a process that is gone) is thrown away
    mkdirSync(join(data, ".restore-partial/repos"), { recursive: true });
    writeFileSync(join(data, ".restore-partial/.writer"), "999999999\n");
    await restore(configFor(data), target);
    expect(readdirSync(data).sort()).toEqual(["gate.db", "repos"]);
  });
});

describe("what backup refuses, and what it leaves", () => {
  test("a folder that isn't new or empty, one inside the data folder, --stamp with no stamp declared, a schema it doesn't know", async () => {
    const s = startTestServer();
    try {
      const taken = dir();
      writeFileSync(join(taken, "x"), "x");
      expect((await failure(backup(s.ctx.config, taken))).code).toBe("backup_target_not_empty");
      expect((await failure(backup(s.ctx.config, join(s.dir, "backups/today")))).code).toBe("backup_inside_data");
      const nostamp = await failure(backup(s.ctx.config, join(dir(), "b"), { stamp: true }));
      expect(nostamp.code).toBe("no_stamp");
      expect(nostamp.hint).toContain("FONTEGO_BACKUP_STAMP");
      expect((await failure(backup(s.ctx.config, join(dir(), "b"), { keep: 0 }))).code).toBe("invalid_keep");
      // An empty folder is fine
      const empty = dir();
      await backup(s.ctx.config, empty);
      expect(existsSync(join(empty, MANIFEST_FILE))).toBe(true);
    } finally {
      s.stop();
    }
    // A database a newer version migrated: left as it is
    const data = dir();
    const ctx = buildContext(configFor(data));
    ctx.db.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    ctx.db.close();
    const e = await failure(backup(configFor(data), join(dir(), "b")));
    expect(e.code).toBe("schema_too_new");
  });

  test("one that fails half-way leaves nothing behind; one running elsewhere is waited for", async () => {
    const s = startTestServer();
    try {
      expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "notes" })).status).toBe(201);
      const target = join(dir(), "b");
      // The workspace is deleted between the database's copy and its repository's
      const e = await failure(backup(s.ctx.config, target, { afterDatabase: () => s.ctx.repos.remove("notes") }));
      expect(e.code).toBe("workspace_gone");
      expect(e.hint).toContain("Run the backup again");
      expect(existsSync(target)).toBe(false);
      expect(existsSync(`${target}.partial`)).toBe(false);

      // Another one writing the same folder now (this process stands in for it)
      mkdirSync(`${target}.partial`);
      writeFileSync(`${target}.partial/.writer`, `${process.pid}\n`);
      expect((await failure(backup(s.ctx.config, target))).code).toBe("backup_running");
      // One a process that is gone left: taken over
      writeFileSync(`${target}.partial/.writer`, "999999999\n");
      await s.ctx.repos.create("notes");
      await backup(s.ctx.config, target);
      expect(existsSync(`${target}.partial`)).toBe(false);
    } finally {
      s.stop();
    }
  });

  test("--stamp tells doctor, and --keep keeps the newest and removes the rest, and only backups", async () => {
    const backups = dir();
    const stamp = join(dir(), "stamps/last-ok");
    const s = startTestServer({ env: { FONTEGO_BACKUP_STAMP: stamp } });
    try {
      const doctor = async () => (await runDoctor(s.ctx.config)).checks.find((c) => c.check === "backups")!;
      expect((await doctor()).status).toBe("fail");
      const names = ["20261201-0300", "20261202-0300", "20261203-0300"];
      for (const name of names) await backup(s.ctx.config, join(backups, name), { stamp: true });
      expect(readFileSync(stamp, "utf8")).toContain(join(backups, "20261203-0300"));
      expect((await doctor()).status).toBe("ok");
      // Not backups: a folder of someone else's, one named .partial that says no writer, and a file
      mkdirSync(join(backups, "mine"));
      mkdirSync(join(backups, "other.partial"));
      writeFileSync(join(backups, "notes.txt"), "x");
      // A backup that stopped half-way, by a process that is gone
      mkdirSync(join(backups, "20261204-0300.partial"));
      writeFileSync(join(backups, "20261204-0300.partial/.writer"), "999999999\n");

      const r = await backup(s.ctx.config, join(backups, "20261205-0300"), { keep: 2 });
      expect(r.removed).toEqual([join(backups, "20261201-0300"), join(backups, "20261202-0300"), join(backups, "20261204-0300.partial")]);
      expect(readdirSync(backups).sort()).toEqual(["20261203-0300", "20261205-0300", "mine", "notes.txt", "other.partial"]);
    } finally {
      s.stop();
    }
  });
});

describe("fontego-server backup and restore", () => {
  test("from the command line, with --json, and errors as the API's", async () => {
    const s = startTestServer();
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "notes", template: "demo" })).status).toBe(201);
    const run = (env: Record<string, string>, ...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, MAIN, ...args], { env: { ...process.env, ...env } });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const backups = dir();
    try {
      // While the server runs
      const made = run({ FONTEGO_DATA_DIR: s.dir }, "backup", join(backups, "one"), "--json");
      expect(made.code).toBe(0);
      expect(JSON.parse(made.out)).toMatchObject({ dir: join(backups, "one"), manifest: { format: 1, workspaces: [{ slug: "notes" }] }, removed: [] });
      const text = run({ FONTEGO_DATA_DIR: s.dir }, "backup", join(backups, "two"), "--keep", "1");
      expect(text.code).toBe(0);
      expect(text.out).toContain(`Backup in ${join(backups, "two")}: the database`);
      expect(text.out).toContain(`Removed 1 older: ${join(backups, "one")}`);
      const again = run({ FONTEGO_DATA_DIR: s.dir }, "backup", join(backups, "two"), "--json");
      expect(again.code).toBe(1);
      expect(JSON.parse(again.out).error).toMatchObject({ code: "backup_target_not_empty", hint: expect.stringContaining("new folder") });
    } finally {
      s.stop();
    }
    const data = join(dir(), "data");
    const restored = run({ FONTEGO_DATA_DIR: data }, "restore", join(backups, "two"));
    expect(restored.code).toBe(0);
    expect(restored.out).toContain(`into ${data}: the database (schema ${SCHEMA_VERSION}) and 1 workspace.`);
    const list = run({ FONTEGO_DATA_DIR: data }, "workspace", "list");
    expect(list.out).toContain("notes");
    const refused = run({ FONTEGO_DATA_DIR: data }, "restore", join(backups, "two"));
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("isn't empty");
    expect(refused.err).toContain("add --database");
    const db = run({ FONTEGO_DATA_DIR: data }, "restore", join(backups, "two"), "--database", "--json");
    expect(db.code).toBe(0);
    expect(JSON.parse(db.out)).toMatchObject({ database: true, setAside: expect.stringContaining("gate.db.before-restore-") });
  }, 30_000);
});
