// Creating a workspace: its id is reserved before its repository is made, so two creations of one id never share it,
// and nobody sees the workspace until it is full. A creation the process died in the middle of stays reserved; after a
// restart, creating it again or deleting it, both supported operations, leave the id usable.

import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { runDoctor } from "../src/install/doctor.ts";
import { buildContext } from "../src/server.ts";
import { serveDir, startTestServer, tempDir } from "./helpers.ts";

const MAIN = join(import.meta.dir, "../src/main.ts");
const FIXTURE = join(import.meta.dir, "fixtures/interrupted-create.ts");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const fontegoServer = (dir: string, ...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, MAIN, ...args], { env: { ...process.env, FONTEGO_DATA_DIR: dir } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

describe("two creations of one id", () => {
  test("over HTTP: one makes the workspace, alone, and the other gets 409", async () => {
    const s = startTestServer();
    try {
      const root = s.ctx.users.create("root@example.org", "Root", true);
      const rootToken = s.ctx.tokens.create(root.id, "test", "person").token;
      for (const [slug, body] of [
        ["race", { template: "demo" }],
        ["race-empty", {}],
      ] as const) {
        const answers = await Promise.all([
          s.call(s.adminToken, "POST", "/v1/workspaces", { slug, ...body }),
          s.call(rootToken, "POST", "/v1/workspaces", { slug, ...body }),
        ]);
        expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
        const winner = answers.findIndex((a) => a.status === 201);
        expect(["creating", "exists"]).toContain(answers[1 - winner]!.data.error.code);
        // Only the winner's creation is in it: its admin, its commit, its change.
        const members = (await s.call(s.adminToken, "GET", `/v1/workspaces/${slug}/members`)).data.members.map((m: any) => m.email);
        expect(members).toEqual([winner === 0 ? "admin@example.org" : "root@example.org"]);
        const commits = (await s.call(s.adminToken, "GET", `/v1/workspaces/${slug}/history`)).data.commits;
        expect(commits).toHaveLength("template" in body ? 1 : 0);
        expect(s.ctx.audit.changes({ workspace: slug, limit: 10 })).toHaveLength(commits.length);
      }
    } finally {
      s.stop();
    }
  });

  test("while one is running, another one, the API's or fontego-server's, gets 409, and so does deleting it", async () => {
    const s = startTestServer();
    try {
      // The first creation holds at its repository until let go.
      let letGo!: () => void;
      const held = new Promise<void>((r) => (letGo = r));
      const create = s.ctx.repos.create.bind(s.ctx.repos);
      s.ctx.repos.create = async (ws) => {
        await held;
        return create(ws);
      };
      const first = s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "slow", template: "demo" });
      while (!s.ctx.workspaces.find("slow")) await Bun.sleep(5);

      expect((await s.call(s.adminToken, "GET", "/v1/workspaces/slow")).status).toBe(404);
      expect((await s.call(s.adminToken, "GET", "/v1/workspaces")).data.workspaces).toEqual([]);
      const again = await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "slow" });
      expect(again.status).toBe(409);
      expect(again.data.error.code).toBe("creating");
      const local = fontegoServer(s.dir, "workspace", "create", "slow", "--json");
      expect(local.code).toBe(1);
      expect(JSON.parse(local.out).error.code).toBe("creating");
      const del = await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/slow", { confirm: "slow" });
      expect(del.status).toBe(409);
      expect(del.data.error.code).toBe("creating");

      letGo();
      expect((await first).status).toBe(201);
      expect((await s.call(s.adminToken, "GET", "/v1/workspaces/slow")).data.head).toEqual(expect.any(String));
    } finally {
      s.stop();
    }
  });
});

describe("a creation interrupted halfway", () => {
  /** A data folder with an admin and Ana, and a creation of "notes" that died at `step`. */
  function interrupted(step: "reserved" | "initialized" | "filled") {
    const dir = tempDir("fontego-interrupted-");
    dirs.push(dir);
    const ctx = buildContext(loadConfig({ FONTEGO_DATA_DIR: dir }));
    const admin = ctx.users.create("admin@example.org", "Admin", true);
    const ana = ctx.users.create("ana@example.org", "Ana");
    const tokens = { admin: ctx.tokens.create(admin.id, "test", "person").token, ana: ctx.tokens.create(ana.id, "test", "person").token };
    ctx.db.close();
    const r = Bun.spawnSync([process.execPath, FIXTURE, dir, "notes", step]);
    expect(r.signalCode).toBe("SIGKILL");
    // Restarted.
    return { dir, tokens, server: serveDir(dir) };
  }

  type Server = ReturnType<typeof serveDir>;

  /** Nobody sees it: not in lists, not to open, sync or join. */
  async function invisible(r: Server, token: string) {
    expect((await r.call(token, "GET", "/v1/workspaces")).data.workspaces).toEqual([]);
    expect((await r.call(token, "GET", "/v1/admin/workspaces")).data.workspaces).toEqual([]);
    expect((await r.call(token, "GET", "/v1/workspaces/notes")).status).toBe(404);
    expect((await r.call(token, "GET", "/v1/workspaces/notes/sync")).status).toBe(404);
    expect((await r.call(token, "PUT", "/v1/workspaces/notes/members/ana@example.org", { role: "editor" })).status).toBe(404);
  }

  /** It works as any workspace: a member writes, and the history and the change log hold just that. */
  async function usable(r: Server, tokens: { admin: string; ana: string }) {
    expect((await r.call(tokens.admin, "PUT", "/v1/workspaces/notes/members/ana@example.org", { role: "editor" })).status).toBe(200);
    const write = await r.call(tokens.ana, "PUT", "/v1/workspaces/notes/files/plan.md", { content: "plan\n" });
    expect(write.status).toBe(201);
    expect((await r.call(tokens.ana, "GET", "/v1/workspaces/notes/sync")).data.head).toBe(write.data.commit);
    expect((await r.call(tokens.ana, "GET", "/v1/workspaces/notes/history")).data.commits).toHaveLength(2);
    expect(r.ctx.audit.changes({ workspace: "notes", limit: 10 }).map((c) => c.user)).toEqual(["ana@example.org", "admin@example.org"]);
    expect(r.ctx.workspaces.members(r.ctx.workspaces.get("notes")!.id).map((m) => [m.email, m.role])).toEqual([
      ["admin@example.org", "admin"],
      ["ana@example.org", "editor"],
    ]);
  }

  test("right after its id was reserved: creating it again over HTTP makes it afresh", async () => {
    const { tokens, server: r } = interrupted("reserved");
    try {
      expect(await r.ctx.repos.exists("notes")).toBe(false);
      await invisible(r, tokens.admin);
      const again = await r.call(tokens.admin, "POST", "/v1/workspaces", { slug: "notes", template: "demo" });
      expect(again.status).toBe(201);
      expect(again.data.imported.files).toBeGreaterThan(0);
      await usable(r, tokens);
    } finally {
      r.stop();
    }
  });

  test("with its repository made and empty: deleting it frees the id, and it can be created", async () => {
    const { tokens, server: r } = interrupted("initialized");
    try {
      expect(await r.ctx.repos.exists("notes")).toBe(true);
      expect(await r.ctx.repos.head("notes")).toBeNull();
      await invisible(r, tokens.admin);
      const taken = await r.call(tokens.admin, "DELETE", "/v1/admin/workspaces/notes", {});
      expect(taken.data.error.code).toBe("confirm");
      expect((await r.call(tokens.admin, "DELETE", "/v1/admin/workspaces/notes", { confirm: "notes" })).data).toEqual({ deleted: "notes" });
      expect(await r.ctx.repos.exists("notes")).toBe(false);
      expect(r.ctx.workspaces.find("notes")).toBeNull();
      expect((await r.call(tokens.admin, "POST", "/v1/workspaces", { slug: "notes", template: "demo" })).status).toBe(201);
      await usable(r, tokens);
    } finally {
      r.stop();
    }
  });

  test("with its files in, before it was published: doctor says so, and fontego-server makes it afresh", async () => {
    const { dir, tokens, server: r } = interrupted("filled");
    try {
      expect(await r.ctx.repos.head("notes")).toEqual(expect.any(String));
      expect(r.ctx.audit.changes({ workspace: "notes", limit: 10 })).toHaveLength(1);
      await invisible(r, tokens.admin);

      const doctor = (await runDoctor({ ...r.ctx.config, publicUrl: r.url })).checks.find((c) => c.check === "workspace creation")!;
      expect(doctor).toMatchObject({ status: "warn", detail: expect.stringContaining("notes was interrupted"), hint: expect.stringContaining("fontego admin workspaces delete notes --confirm notes") });
      expect(fontegoServer(dir, "workspace", "list").out).toContain("notes  notes  (creation interrupted");
      // The same command as at first: the interrupted creation is started afresh, and what it logged goes with it.
      const local = fontegoServer(dir, "workspace", "create", "notes", "--template", "demo", "--json");
      expect(local.code).toBe(0);
      expect(JSON.parse(local.out)).toMatchObject({ slug: "notes", owner: "admin@example.org" });
      expect(r.ctx.audit.changes({ workspace: "notes", limit: 10 })).toHaveLength(1);
      await usable(r, tokens);
      expect((await runDoctor({ ...r.ctx.config, publicUrl: r.url })).checks.some((c) => c.check === "workspace creation")).toBe(false);
    } finally {
      r.stop();
    }
  });

  test("init run again after it was interrupted makes the first workspace", async () => {
    const { dir, server: r } = interrupted("filled");
    r.stop();
    const init = fontegoServer(dir, "init", "admin@example.org", "--workspace", "notes", "--template", "demo", "--json");
    expect(init.code).toBe(0);
    expect(JSON.parse(init.out).workspace).toMatchObject({ slug: "notes", created: true, head: expect.any(String) });
  });
});
