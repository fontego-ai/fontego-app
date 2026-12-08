// Packing the repositories while they are written to: nothing a ref, a reflog or a write in flight reaches is ever
// lost, history stays as it was, one pack at a time across processes, and the server does it by itself.

import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, gitText } from "../src/git.ts";
import { runDoctor } from "../src/install/doctor.ts";
import { GitDiskStore, LEFTOVER_MS, LOCK_STALE_MS } from "../src/storage/git-disk.ts";
import { RepoBusyError, type PackMode, type PackOutcome } from "../src/storage/types.ts";
import { packNeeded, RepoUpkeep, UPKEEP_LIMITS } from "../src/storage/upkeep.ts";
import { startTestServer, tempDir } from "./helpers.ts";

const dir = tempDir("fontego-packing-");
const store = new GitDiskStore(dir);
const enc = (s: string) => new TextEncoder().encode(s);
const author = { name: "Ana", email: "ana@example.org" };
const gitDirOf = (ws: string, root = dir) => join(root, `${ws}.git`);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Some made-up text that compresses as text does, different for each seed */
const text = (seed: number, lines = 40) => Array.from({ length: lines }, (_, i) => `line ${i} of file ${seed}: ${(seed * 7919 + i * 104729).toString(36)}`).join("\n") + "\n";

/** A commit of `files` new files on top of the head */
async function commitFiles(s: GitDiskStore, ws: string, from: number, files: number, message = `files from ${from}`) {
  const changes = Array.from({ length: files }, (_, i) => ({ kind: "put" as const, path: `f/${from + i}.md`, bytes: enc(text(from + i)), mode: "100644" }));
  return (await s.commit(ws, { parent: await s.head(ws), changes, author, message }))!;
}

/** Everything a pack must leave as it was: refs, reflogs, history, and every object they reach */
async function snapshot(gitDir: string) {
  return {
    refs: await gitText(["for-each-ref", "--format=%(refname) %(objectname)"], { gitDir }),
    reflog: readFileSync(join(gitDir, "logs/refs/heads/main"), "utf8"),
    history: await gitText(["log", "--format=%H %P %T %an %ae %at %s", "main"], { gitDir }),
    objects: (await gitText(["rev-list", "--all", "--reflog", "--objects"], { gitDir })).split("\n").sort().join("\n"),
  };
}

const fsck = (gitDir: string) => git(["fsck", "--full", "--strict", "--no-dangling"], { gitDir });
const has = async (gitDir: string, oid: string) => (await git(["cat-file", "-e", oid], { gitDir, ok: [0, 1, 128] })).code === 0;
function packed(o: PackOutcome) {
  if (o.status !== "packed") throw new Error(`not packed: ${JSON.stringify(o)}`);
  return o;
}

describe("packing a repository", () => {
  test("loose, then full: history, refs, reflogs and every object stay, and what nothing reaches is kept", async () => {
    await store.create("keep");
    const gitDir = gitDirOf("keep");
    for (let i = 0; i < 6; i++) await commitFiles(store, "keep", i * 50, 50);
    // A write in flight: its object is written, and nothing reaches it until its commit moves the ref
    const inFlight = (await gitText(["hash-object", "-w", "--stdin"], { gitDir, input: "a write in flight\n" })).trim();
    const before = await snapshot(gitDir);
    const stats = (await store.objects("keep"))!;
    expect(stats.loose.objects).toBeGreaterThan(300);
    expect(stats.packed.packs).toBe(0);

    const loose = packed(await store.pack("keep", "loose"));
    expect(loose.before.loose.objects).toBe(stats.loose.objects);
    expect(loose.after.loose.objects).toBe(1); // only the write in flight
    expect(loose.after.packed.packs).toBe(1);
    expect(await snapshot(gitDir)).toEqual(before);
    expect(await has(gitDir, inFlight)).toBe(true);

    await commitFiles(store, "keep", 1000, 20);
    const again = await snapshot(gitDir);
    const full = packed(await store.pack("keep", "full"));
    expect(full.after.loose.objects).toBe(0);
    expect(full.after.packed.packs).toBe(2); // what refs reach, and the cruft pack with the write in flight
    expect(await snapshot(gitDir)).toEqual(again);
    expect(await has(gitDir, inFlight)).toBe(true);
    await fsck(gitDir);
    // Nothing of git's own housekeeping: no reflog expired, no gc, no server info
    expect(existsSync(join(gitDir, "info/refs"))).toBe(false);
    expect(existsSync(join(gitDir, PACK_LOCK_NAME))).toBe(false);
  });

  test("writes go on while it packs, and none of them loses anything", async () => {
    await store.create("busy");
    const gitDir = gitDirOf("busy");
    await commitFiles(store, "busy", 0, 3000);
    const commits: string[] = [];
    let writing = true;
    const writes = (async () => {
      for (let i = 0; i < 40; i++) commits.push(await commitFiles(store, "busy", 10_000 + i * 10, 10, `write ${i}`));
      writing = false;
    })();
    const packs: PackMode[] = [];
    while (writing) {
      const mode: PackMode = packs.length % 2 ? "full" : "loose";
      packed(await store.pack("busy", mode));
      packs.push(mode);
    }
    await writes;
    expect(packs.length).toBeGreaterThan(1);
    // Every commit there, in order, with every file of it readable
    const log = (await gitText(["rev-list", "--first-parent", "main"], { gitDir })).trim().split("\n").reverse();
    expect(log.slice(-40)).toEqual(commits);
    for (const i of [0, 17, 39]) {
      const e = await store.entry("busy", commits[i]!, `f/${10_000 + i * 10 + 3}.md`);
      expect(new TextDecoder().decode(await store.readBlob("busy", e!.hash))).toBe(text(10_000 + i * 10 + 3));
    }
    packed(await store.pack("busy", "full"));
    await fsck(gitDir);
    expect((await store.objects("busy"))!.loose.objects).toBe(0);
  }, 60_000);

  test("one pack of a repository at a time: this process, or another one's lock", async () => {
    await store.create("lock");
    const lockPath = join(gitDirOf("lock"), PACK_LOCK_NAME);
    await commitFiles(store, "lock", 0, 2000);
    const first = store.pack("lock", "full");
    expect(await store.pack("lock", "loose")).toEqual({ status: "busy", holder: `this process (pid ${process.pid})` });
    packed(await first);

    // Another process holds it while it beats
    writeFileSync(lockPath, "4242 other-host\n");
    expect(await store.pack("lock", "loose")).toEqual({ status: "busy", holder: "pid 4242 on other-host" });
    // A lock that stopped beating is taken over (a pid tells nothing once a container starts again)
    const old = new Date(Date.now() - LOCK_STALE_MS - 1000);
    utimesSync(lockPath, old, old);
    expect((await store.pack("lock", "loose")).status).toBe("packed");
    expect(existsSync(lockPath)).toBe(false);
  }, 30_000);

  test("without room for the new packs it doesn't start, and says how much it needs", async () => {
    const tight = new GitDiskStore(dir, { freeBytes: async () => 1000 });
    const outcome = await tight.pack("keep", "full");
    expect(outcome).toMatchObject({ status: "no_room", free: 1000 });
    expect((outcome as { need: number }).need).toBeGreaterThan(64 * 1024 * 1024);
    expect(await new GitDiskStore(dir, { freeBytes: async () => null }).pack("keep", "loose")).toMatchObject({ status: "packed" });
  });

  test("deleting a repository stops its pack, git's children too; another process's pack holds it", async () => {
    await store.create("gone");
    const gitDir = gitDirOf("gone");
    // Bytes that don't compress, so the pack takes a while
    const noise = new Uint8Array(24 * 1024 * 1024);
    for (let i = 0; i < noise.length; i += 65536) crypto.getRandomValues(noise.subarray(i, i + 65536));
    await store.commit("gone", { parent: null, changes: [{ kind: "put", path: "noise.bin", bytes: noise, mode: "100644" }], author, message: "noise" });
    const pack = store.pack("gone", "full").then(
      () => "finished",
      (e: Error) => e.name,
    );
    await Bun.sleep(100);
    await store.remove("gone");
    expect(await pack).toBe("AbortError");
    await Bun.sleep(300);
    expect(existsSync(gitDir)).toBe(false); // nothing left writing into it

    await store.create("held");
    writeFileSync(join(gitDirOf("held"), PACK_LOCK_NAME), "4242 other-host\n");
    await expect(store.remove("held")).rejects.toBeInstanceOf(RepoBusyError);
    expect(existsSync(gitDirOf("held"))).toBe(true);
  }, 30_000);

  test("what a pack cut short left: its whole packs are packed again, its halves go once old", async () => {
    await store.create("cut");
    const gitDir = gitDirOf("cut");
    const packDir = join(gitDir, "objects/pack");
    await commitFiles(store, "cut", 0, 100);
    packed(await store.pack("cut", "full"));
    const name = readdirSync(packDir).find((n) => n.startsWith("pack-") && n.endsWith(".pack") && !existsSync(join(packDir, n.replace(/\.pack$/, ".mtimes"))))!;
    const base = name.slice(0, -".pack".length);
    const hour = new Date(Date.now() - LEFTOVER_MS - 60_000);
    // A whole pack under its temporary name, as git leaves one when it is stopped before renaming it: git reads it
    for (const ext of [".pack", ".idx"]) {
      copyFileSync(join(packDir, base + ext), join(packDir, `.tmp-4242-${base}${ext}`));
      utimesSync(join(packDir, `.tmp-4242-${base}${ext}`), hour, hour);
    }
    // And halves: a pack being written, an object being written; an old one and one of now
    writeFileSync(join(packDir, "tmp_pack_old"), "half");
    utimesSync(join(packDir, "tmp_pack_old"), hour, hour);
    writeFileSync(join(packDir, "tmp_pack_now"), "half");
    writeFileSync(join(gitDir, "objects", "tmp_obj_old"), "half");
    utimesSync(join(gitDir, "objects", "tmp_obj_old"), hour, hour);

    const stats = (await store.objects("cut"))!;
    expect(stats.leftovers).toBe(1);
    expect(packNeeded(stats, "auto")).toBe("full");
    const before = await snapshot(gitDir);
    packed(await store.pack("cut", "full"));
    expect(await snapshot(gitDir)).toEqual(before);
    const left = readdirSync(packDir);
    expect(left.filter((n) => n.startsWith(".tmp-"))).toEqual([]);
    expect(left).toContain("tmp_pack_now"); // maybe a pack running now: not old enough to go
    expect(left).not.toContain("tmp_pack_old");
    expect(existsSync(join(gitDir, "objects", "tmp_obj_old"))).toBe(false);
    expect((await store.objects("cut"))!.leftovers).toBe(0);
    await fsck(gitDir);
  });
});

const PACK_LOCK_NAME = "fontego-pack.lock";
const stats = (loose: number, packs: number, extra: Partial<{ looseBytes: number; leftovers: number; garbage: number }> = {}) => ({
  loose: { objects: loose, bytes: extra.looseBytes ?? loose * 100 },
  packed: { packs, objects: 0, bytes: 0 },
  leftovers: extra.leftovers ?? 0,
  garbage: { files: extra.garbage ?? 0, bytes: 0 },
});

describe("when a repository is packed", () => {
  test("by itself past a limit; asked, whatever is loose; whole when packs pile up or one was cut short", () => {
    expect(packNeeded(stats(999, 3), "auto")).toBeNull();
    expect(packNeeded(stats(1000, 3), "auto")).toBe("loose");
    expect(packNeeded(stats(10, 3, { looseBytes: UPKEEP_LIMITS.looseBytes }), "auto")).toBe("loose");
    expect(packNeeded(stats(0, 16), "auto")).toBe("full");
    expect(packNeeded(stats(0, 1, { leftovers: 1 }), "auto")).toBe("full");
    expect(packNeeded(stats(3, 1), "now")).toBe("loose");
    expect(packNeeded(stats(0, 1), "now")).toBeNull();
    expect(packNeeded(stats(0, 1, { garbage: 2 }), "now")).toBe("loose");
    expect(packNeeded(stats(0, 1), "full")).toBe("full");
  });

  test("a while after a write, once however many come; at start, every one; a loose pack leaves no pile of packs", async () => {
    const root = tempDir("fontego-upkeep-");
    const calls: Array<[string, PackMode]> = [];
    const s = new (class extends GitDiskStore {
      override pack(ws: string, mode: PackMode, opts?: { signal?: AbortSignal }) {
        calls.push([ws, mode]);
        return super.pack(ws, mode, opts);
      }
    })(root);
    for (const ws of ["a", "b"]) {
      await s.create(ws);
      await commitFiles(s, ws, 0, 30);
    }
    const limits = { looseObjects: 20, looseBytes: 1 << 40, packs: 3 };
    const upkeep = new RepoUpkeep(s, () => ["a", "b"], { checkAfterMs: 50, startAfterMs: 20, limits });
    upkeep.wrote("a"); // not started: nothing
    upkeep.start();
    await Bun.sleep(60);
    await upkeep.idle();
    expect(calls).toEqual([
      ["a", "loose"],
      ["b", "loose"],
    ]);
    expect(upkeep.stateOf("a")).toMatchObject({ state: null, last: { mode: "loose", status: "packed" } });

    // Five writes, one look; a loose pack that leaves three packs is followed by a full one
    calls.length = 0;
    for (let i = 0; i < 5; i++) await commitFiles(s, "a", 100 + i * 10, 10);
    for (let i = 0; i < 5; i++) upkeep.wrote("a");
    await Bun.sleep(80);
    await upkeep.idle();
    expect(calls).toEqual([["a", "loose"]]);
    expect((await s.objects("a"))!.packed.packs).toBe(2);
    calls.length = 0;
    await commitFiles(s, "a", 900, 30);
    upkeep.wrote("a");
    await Bun.sleep(80);
    await upkeep.idle();
    expect(calls).toEqual([
      ["a", "loose"],
      ["a", "full"],
    ]);
    expect((await s.objects("a"))!.packed.packs).toBe(1);

    // Asked: queued, the strongest way it was asked; stopped, nothing more runs
    calls.length = 0;
    upkeep.request(["b"], "now");
    upkeep.request(["b"], "full");
    await upkeep.idle();
    expect(calls).toEqual([["b", "full"]]);
    upkeep.wrote("b");
    upkeep.stop();
    await Bun.sleep(80);
    expect(calls).toEqual([["b", "full"]]);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("packing on a server", () => {
  const s = startTestServer();
  afterAll(() => s.stop());
  const put = (ws: string, files: number, from = 0) =>
    s.call(s.adminToken, "POST", `/v1/workspaces/${ws}/changes`, {
      baseCommit: null,
      ops: Array.from({ length: files }, (_, i) => ({ op: "put", path: `n/${from + i}.md`, content: text(from + i), baseHash: null })),
    });

  test("what each repository takes, and packing it now through the API, for server admins only", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "notes" });
    expect((await put("notes", 30)).status).toBe(201);
    const report = (await s.call(s.adminToken, "GET", "/v1/admin/storage")).data;
    const row = report.workspaces.find((w: any) => w.slug === "notes");
    expect(row).toMatchObject({ archived: false, packs: 0, needs: null, state: null, last: null });
    expect(row.looseObjects).toBeGreaterThan(30);
    expect(report.total.looseObjects).toBeGreaterThanOrEqual(row.looseObjects);
    expect(report.free).toBeGreaterThan(0);

    const ana = s.person("ana@example.org");
    expect((await s.call(ana.token, "GET", "/v1/admin/storage")).status).toBe(403);
    expect((await s.call(ana.token, "POST", "/v1/admin/storage/repack", {})).status).toBe(403);
    const unknown = await s.call(s.adminToken, "POST", "/v1/admin/storage/repack", { workspaces: ["nope"] });
    expect([unknown.status, unknown.data.error.code]).toEqual([404, "not_found"]);

    const queued = await s.call(s.adminToken, "POST", "/v1/admin/storage/repack", { workspaces: "notes" });
    expect([queued.status, queued.data]).toEqual([202, { queued: ["notes"], full: false }]);
    await s.ctx.upkeep.idle();
    const after = (await s.call(s.adminToken, "GET", "/v1/admin/storage")).data.workspaces.find((w: any) => w.slug === "notes");
    expect(after).toMatchObject({ looseObjects: 0, packs: 1, state: null, last: { mode: "loose", status: "packed" } });
    expect(after.last.detail).toContain("→ 1 pack(s)");

    expect((await s.call(s.adminToken, "POST", "/v1/admin/storage/repack", { full: true })).data).toEqual({ queued: ["notes"], full: true });
    await s.ctx.upkeep.idle();
    expect((await s.call(s.adminToken, "GET", "/v1/admin/storage")).data.workspaces[0].last).toMatchObject({ mode: "full", status: "packed" });
  });

  test("a write has its workspace looked at later; deleting it while another process packs it waits", async () => {
    const looked: string[] = [];
    const wrote = s.ctx.upkeep.wrote.bind(s.ctx.upkeep);
    s.ctx.upkeep.wrote = (slug: string) => void looked.push(slug);
    expect((await put("notes", 2, 100)).status).toBe(201);
    s.ctx.upkeep.wrote = wrote;
    expect(looked).toEqual(["notes"]);

    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "old" });
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/old/archived");
    const lock = join(s.dir, "repos", "old.git", PACK_LOCK_NAME);
    writeFileSync(lock, "4242 other-host\n");
    const held = await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/old", { confirm: "old" });
    expect([held.status, held.data.error.code]).toEqual([409, "repository_busy"]);
    expect(held.data.error.message).toContain("pid 4242 on other-host");
    rmSync(lock);
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/old", { confirm: "old" })).status).toBe(200);
  });

  test("doctor says which repositories wait to be packed, and what to do", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "big" });
    await commitFiles(s.ctx.repos as GitDiskStore, "big", 0, 1200);
    const check = async () => (await runDoctor({ ...s.ctx.config })).checks.find((c) => c.check === "repositories")!;
    const waiting = await check();
    expect(waiting.status).toBe("warn");
    expect(waiting.detail).toMatch(/big: \d+ loose objects/);
    expect(waiting.hint).toContain("fontego-server repack");
    packed(await s.ctx.repos.pack("big", "loose"));
    expect(await check()).toMatchObject({ status: "ok", detail: expect.stringContaining("packed") });
  }, 30_000);
});
