// Before a server holds real data: an older fontego-server never runs on a database a newer one upgraded, and a
// backup (fontego-server backup: the database, then the repositories), restored into an empty folder, gives back the
// same people, roles and files. backup.test.ts goes through backups and restores themselves.

import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { backup } from "../src/backup/backup.ts";
import { restore } from "../src/backup/restore.ts";
import { loadConfig, VERSION } from "../src/config.ts";
import { SCHEMA_VERSION } from "../src/db/database.ts";
import { runDoctor } from "../src/install/doctor.ts";
import { buildContext } from "../src/server.ts";
import { serveDir, startTestServer, tempDir } from "./helpers.ts";
import { bands, RED } from "./photo-fixtures.ts";

const MAIN = join(import.meta.dir, "../src/main.ts");
const dirs: string[] = [];
const dir = (prefix: string) => {
  const d = tempDir(prefix);
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("a database from a newer version", () => {
  test("stops an older server with what to do, and stays as it was", () => {
    const data = dir("fontego-future-");
    const ctx = buildContext(loadConfig({ FONTEGO_DATA_DIR: data }));
    ctx.users.create("admin@example.org", "Admin", true);
    ctx.db.close();
    // What a newer version would have done: one more migration.
    const future = new Database(join(data, "gate.db"));
    future.run("CREATE TABLE from_the_future (x TEXT)");
    future.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    future.close();

    expect(() => buildContext(loadConfig({ FONTEGO_DATA_DIR: data }))).toThrow(
      `is at schema version ${SCHEMA_VERSION + 1}, made by a newer fontego-server; this one (${VERSION}) knows up to version ${SCHEMA_VERSION}`,
    );

    const run = (...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, MAIN, ...args], { env: { ...process.env, FONTEGO_DATA_DIR: data, FONTEGO_PORT: "1" } });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const serve = run("serve");
    expect(serve.code).toBe(1);
    expect(serve.err).toContain("made by a newer fontego-server");
    expect(serve.err).toContain("restore the backup taken before the upgrade");
    const json = JSON.parse(run("user", "list", "--json").out);
    expect(json.error).toMatchObject({ code: "schema_too_new", hint: expect.stringContaining("Run the newer fontego-server again") });
    const doctor = run("doctor", "--json");
    expect(doctor.code).toBe(1);
    expect(JSON.parse(doctor.out).checks.find((c: any) => c.check === "database")).toMatchObject({ status: "fail", hint: expect.stringContaining("restore the backup") });

    // Nothing was migrated or rewritten.
    const after = new Database(join(data, "gate.db"), { readonly: true });
    expect((after.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION + 1);
    expect(after.query("SELECT name FROM sqlite_master WHERE name = 'from_the_future'").get()).toEqual({ name: "from_the_future" });
    after.close();
  });
});

describe("restoring a backup", () => {
  test("a server started from a restored copy knows the members, their roles and every workspace's files", async () => {
    const s = startTestServer();
    const admin = s.adminToken;
    const ana = s.person("ana@example.org", "Ana");
    const bea = s.person("bea@example.org", "Bea");
    const carl = s.person("carl@example.org", "Carl");
    const put = (token: string, ws: string, path: string, content: string, baseHash: string | null = null) =>
      s.call(token, "PUT", `/v1/workspaces/${ws}/files/${path}`, { content, ...(baseHash ? { baseHash } : {}) });

    // handbook: from a template; notes: written by people; old: archived.
    expect((await s.call(admin, "POST", "/v1/workspaces", { slug: "handbook", template: "demo" })).status).toBe(201);
    expect((await s.call(admin, "POST", "/v1/workspaces", { slug: "notes" })).status).toBe(201);
    expect((await s.call(admin, "POST", "/v1/workspaces", { slug: "old" })).status).toBe(201);
    for (const [ws, email, role] of [
      ["handbook", "ana@example.org", "editor"],
      ["handbook", "bea@example.org", "reader"],
      ["notes", "ana@example.org", "admin"],
      ["notes", "bea@example.org", "editor"],
    ]) {
      expect((await s.call(admin, "PUT", `/v1/workspaces/${ws}/members/${email}`, { role })).status).toBe(200);
    }
    const first = (await put(ana.token, "notes", "plan.md", "first\n")).data;
    const second = (await put(bea.token, "notes", "plan.md", "second\n", first.changes[0].hash)).data;
    expect((await put(admin, "old", "keep.md", "kept\n")).status).toBe(201);
    expect((await s.call(admin, "PUT", "/v1/admin/workspaces/old/archived")).status).toBe(200);

    // What each workspace should give back: a revision and a file at it.
    const known: Record<string, { rev: string; path: string; content: string; head: string }> = {};
    for (const [ws, path] of [
      ["handbook", "knowledge/pricing.md"],
      ["notes", "plan.md"],
      ["old", "keep.md"],
    ] as const) {
      const head = (await s.call(admin, "GET", `/v1/workspaces/${ws}`)).data.head;
      const rev = ws === "notes" ? first.commit : head;
      known[ws] = { rev, path, head, content: (await s.call(admin, "GET", `/v1/workspaces/${ws}/files/${path}?rev=${rev}`)).data };
    }
    expect(known.notes!.content).toBe("first\n");
    expect(known.notes!.head).toBe(second.commit);
    // A photo lives with its account, in the database
    const photoUrl = (await s.call(ana.token, "PATCH", "/v1/me", { photo: Buffer.from(bands(64, 64, [RED])).toString("base64") })).data.user.photoUrl as string;
    const photo = new Uint8Array(await (await fetch(s.url + photoUrl, { headers: { authorization: `Bearer ${bea.token}` } })).arrayBuffer());

    // The backup, while the server runs (fontego-server backup): the database first, then the repositories.
    const taken = join(dir("fontego-backup-"), "today");
    await backup(s.ctx.config, taken);
    // Written after the backup: lost with the machine.
    expect((await put(ana.token, "notes", "later.md", "after the backup\n")).status).toBe(201);
    s.stop();

    // Restored into an empty folder (fontego-server restore), on another machine.
    const restored = join(dir("fontego-restored-"), "data");
    await restore(loadConfig({ FONTEGO_DATA_DIR: restored }), taken);
    const r = serveDir(restored);
    try {
      // Who sees what, with which role: the same tokens work.
      const mine = async (token: string) => Object.fromEntries((await r.call(token, "GET", "/v1/workspaces")).data.workspaces.map((w: any) => [w.slug, w.role]));
      expect(await mine(ana.token)).toEqual({ handbook: "editor", notes: "admin" });
      expect(await mine(bea.token)).toEqual({ handbook: "reader", notes: "editor" });
      expect(await mine(carl.token)).toEqual({});
      expect((await r.call(admin, "GET", "/v1/workspaces/handbook/members")).data.members.map((m: any) => [m.email, m.role])).toEqual([
        ["admin@example.org", "admin"],
        ["ana@example.org", "editor"],
        ["bea@example.org", "reader"],
      ]);

      // Every workspace: its head as backed up, and the known file at the known revision.
      for (const [ws, k] of Object.entries(known)) {
        expect((await r.call(admin, "GET", `/v1/workspaces/${ws}`)).data.head).toBe(k.head);
        const file = await r.call(admin, "GET", `/v1/workspaces/${ws}/files/${k.path}?rev=${k.rev}`);
        expect(file.status).toBe(200);
        expect(file.data).toBe(k.content);
        expect(file.res.headers.get("x-rev")).toBe(k.rev);
        expect((await r.call(admin, "GET", `/v1/workspaces/${ws}/history`)).data.commits.map((c: any) => c.commit)).toContain(k.rev);
      }
      expect((await r.call(ana.token, "GET", "/v1/workspaces/notes/files/plan.md")).data).toBe("second\n");
      expect((await r.call(ana.token, "GET", "/v1/workspaces/notes/files/later.md")).status).toBe(404);
      expect((await r.call(ana.token, "GET", "/v1/me")).data.user.photoUrl).toBe(photoUrl);
      const restoredPhoto = await fetch(r.url + photoUrl, { headers: { authorization: `Bearer ${bea.token}` } });
      expect(new Uint8Array(await restoredPhoto.arrayBuffer())).toEqual(photo);

      // What each role may do.
      expect((await r.call(ana.token, "PUT", "/v1/workspaces/handbook/files/new.md", { content: "x\n" })).status).toBe(201);
      expect((await r.call(bea.token, "PUT", "/v1/workspaces/handbook/files/other.md", { content: "x\n" })).status).toBe(403);
      expect((await r.call(carl.token, "GET", "/v1/workspaces/handbook")).status).toBe(404);
      expect((await r.call(admin, "PUT", "/v1/workspaces/old/files/more.md", { content: "x\n" })).data.error.code).toBe("archived");

      const report = await runDoctor({ ...r.ctx.config, publicUrl: r.url });
      const status = Object.fromEntries(report.checks.map((c) => [c.check, c.status]));
      expect(status).toMatchObject({ "data folder": "ok", database: "ok", storage: "ok" });
    } finally {
      r.stop();
    }
  });
});
