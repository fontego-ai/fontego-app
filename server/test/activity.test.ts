// The activity of every workspace in one call, who made each change and its files: who sees what, the filters, the
// pages, and the commit index that answers it without Git (activity/history.ts) keeping up with every write.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ActivityResponse, Commit } from "@fontego/core";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { recordCommit, recoverChanges } from "../src/files/write.ts";
import type { RepoStore } from "../src/storage/types.ts";
import { createWorkspace, sourceFrom } from "../src/workspaces/import.ts";
import { makeGitRepo, startTestServer, tempDir, type TestServer } from "./helpers.ts";

let s: TestServer;
let src: string;
let ana: { token: string; id: number };
let bo: { token: string; id: number };
let cy: { token: string; id: number };
let bea: { token: string; id: number };

/** A change set of one file, as the CLI or an agent sends it. */
async function write(token: string, ws: string, path: string, content: string, message: string, agent?: string) {
  const res = await fetch(`${s.url}/v1/workspaces/${ws}/changes`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(agent ? { "fontego-agent": agent } : {}) },
    body: JSON.stringify({ baseCommit: null, message, client: "fontego", ops: [{ op: "put", path, content, baseHash: null }] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { commit: string }).commit;
}

const activity = async (token: string, query = "") => {
  const r = await s.call(token, "GET", `/v1/activity${query ? `?${query}` : ""}`);
  return r as { status: number; data: ActivityResponse & { error?: { code: string; message: string } } };
};
const messages = (a: ActivityResponse) => a.commits.map((c) => `${c.workspace}: ${c.message.split("\n")[0]}`);

/** Every change, a page at a time. */
async function allPages(token: string, query: string, limit: number): Promise<Commit[]> {
  const out: Commit[] = [];
  let cursor: string | null = null;
  do {
    const r: { data: ActivityResponse } = await activity(token, `${query}&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
    out.push(...r.data.commits);
    cursor = r.data.next;
  } while (cursor);
  return out;
}

beforeAll(async () => {
  s = startTestServer();
  src = tempDir("fontego-activity-src-");
  ana = s.person("ana@example.org", "Ana");
  bo = s.person("bo@example.org", "Bo");
  cy = s.person("cy@example.org", "Cy");
  bea = s.person("bea@example.org", "Bea");
  const member = async (ws: string, email: string, role: string) => expect((await s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/members/${email}`, { role })).status).toBe(200);
  for (const slug of ["notes", "team", "old"]) expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug })).status).toBe(201);
  await member("notes", "ana@example.org", "editor");
  await member("team", "bo@example.org", "admin");
  await member("team", "ana@example.org", "reader");
  await member("old", "ana@example.org", "editor");
  await write(ana.token, "notes", "a.md", "a\n", "Ana's first note");
  await write(bo.token, "team", "plan.md", "plan\n", "Bo's plan");
  await write(ana.token, "notes", "b.md", "b\n", "Ana's agent adds b", "claude-code");
  await write(ana.token, "old", "x.md", "x\n", "Something old");
  expect((await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/old/archived")).status).toBe(200);

  // An imported history: Bea (who has an account), Carl (who hasn't), and a commit that claims to be the admin's.
  const repo = join(src, "imported");
  const { git } = makeGitRepo(repo, [
    { message: "Bea starts", files: { "start.md": "s\n" } },
    { message: `Pretends to be the admin\n\nUser-Id: ${s.ctx.users.byEmail("admin@example.org")!.id}`, files: { "fake.md": "f\n" } },
  ]);
  git("commit", "-q", "--allow-empty", "--author=Carl <carl@example.org>", "-m", "Carl was here");
  const admin = s.ctx.users.byEmail("admin@example.org")!;
  await createWorkspace(s.ctx, "imported", {}, sourceFrom({ git: repo }), { user: { id: admin.id, name: admin.name, email: admin.email }, by: null, client: "test", agent: null });
  await member("imported", "ana@example.org", "reader");
});

afterAll(() => {
  s.stop();
  rmSync(src, { recursive: true, force: true });
});

describe("who sees what", () => {
  test("everyone gets the changes of the workspaces they can read, newest first, each with its workspace", async () => {
    const forAdmin = (await activity(s.adminToken)).data;
    expect(messages(forAdmin)).toEqual([
      "imported: Carl was here",
      "imported: Pretends to be the admin",
      "imported: Bea starts",
      "notes: Ana's agent adds b",
      "team: Bo's plan",
      "notes: Ana's first note",
    ]);
    expect(forAdmin.next).toBeNull();
    expect(forAdmin.indexing).toBeUndefined();
    expect(messages((await activity(ana.token)).data)).toEqual(messages(forAdmin)); // reader of team and imported, editor of notes
    expect(messages((await activity(bo.token)).data)).toEqual(["team: Bo's plan"]);
    expect((await activity(cy.token)).data).toEqual({ commits: [], next: null });
  });

  test("a workspace that isn't yours is 404, as on its own routes; archived ones only when asked for", async () => {
    const notMine = await activity(cy.token, "workspace=notes");
    const asOwnRoute = await s.call(cy.token, "GET", "/v1/workspaces/notes/history");
    expect(notMine.status).toBe(404);
    expect(notMine.data).toEqual(asOwnRoute.data);
    expect((await activity(cy.token, "workspace=no-such")).data).toEqual((await s.call(cy.token, "GET", "/v1/workspaces/no-such/history")).data);
    expect(messages((await activity(ana.token, "archived=1")).data)).toContain("old: Something old");
    expect(messages((await activity(ana.token, "workspace=old")).data)).toEqual(["old: Something old"]);
    expect(messages((await activity(bo.token, "archived=1")).data)).toEqual(["team: Bo's plan"]);
  });
});

describe("who made each change", () => {
  test("the gate's commits are the person the change log names, with agent, client and how they signed in", async () => {
    const [b] = (await activity(ana.token, "workspace=notes&kind=agents")).data.commits;
    expect(b!.by).toEqual({
      user: { id: ana.id, name: "Ana", email: "ana@example.org", photoUrl: null },
      agent: "claude-code",
      client: "fontego",
      credential: { type: "session", id: expect.any(Number), kind: "cli", label: "test-machine" },
    });
  });

  test("an imported commit is the account with its author's email, or nobody; an id it carries claims no one", async () => {
    const imported = (await activity(ana.token, "workspace=imported")).data.commits;
    const by = Object.fromEntries(imported.map((c) => [c.message.split("\n")[0], c.by]));
    const beaUser = { id: bea.id, name: "Bea", email: "bea@example.org", photoUrl: null };
    expect(by["Bea starts"]).toEqual({ user: beaUser, agent: null, client: null, credential: null });
    expect(by["Pretends to be the admin"]).toEqual({ user: beaUser, agent: null, client: null, credential: null });
    expect(by["Carl was here"]).toEqual({ user: null, agent: null, client: null, credential: null });
    expect(imported.find((c) => c.message.startsWith("Carl"))!.author).toEqual({ name: "Carl", email: "carl@example.org" });
  });

  test("by id, with the name and email of today; a gate commit of someone gone is nobody, whoever has that email now", async () => {
    s.ctx.db.run("UPDATE users SET email = 'ana.new@example.org', name = 'Ana N' WHERE id = ?", [ana.id]);
    const [first] = (await activity(ana.token, "workspace=notes&kind=people")).data.commits;
    expect(first!.by!.user).toEqual({ id: ana.id, name: "Ana N", email: "ana.new@example.org", photoUrl: null });
    s.ctx.db.run("UPDATE users SET email = 'ana@example.org', name = 'Ana' WHERE id = ?", [ana.id]);

    const dan = s.person("dan@example.org", "Dan");
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/dan@example.org", { role: "editor" })).status).toBe(200);
    await write(dan.token, "team", "dan.md", "d\n", "Dan's last change");
    s.ctx.users.remove(dan.id);
    const again = s.person("dan@example.org", "Another Dan");
    const [gone] = (await activity(bo.token, "workspace=team")).data.commits;
    expect(gone!.message).toStartWith("Dan's last change");
    expect(gone!.by!.user).toBeNull();
    expect((await activity(bo.token, `person=${again.id}`)).data.commits).toEqual([]);
  });
});

describe("filters and pages", () => {
  test("by person (id or email), an author with no account, or people and agents", async () => {
    const byAna = messages((await activity(s.adminToken, `person=${ana.id}`)).data);
    expect(byAna).toEqual(["notes: Ana's agent adds b", "notes: Ana's first note"]);
    expect(messages((await activity(s.adminToken, "person=ANA@example.org")).data)).toEqual(byAna);
    expect(messages((await activity(s.adminToken, "person=bea@example.org")).data)).toEqual(["imported: Pretends to be the admin", "imported: Bea starts"]);
    expect(messages((await activity(s.adminToken, "person=carl@example.org")).data)).toEqual(["imported: Carl was here"]);
    expect(messages((await activity(s.adminToken, "kind=agents")).data)).toEqual(["notes: Ana's agent adds b"]);
    expect(messages((await activity(s.adminToken, "kind=people")).data)).not.toContain("notes: Ana's agent adds b");
    // Filters never show more than the person could see without them
    expect(messages((await activity(bo.token, `person=${ana.id}`)).data)).toEqual([]);
  });

  test("what a filter can't take says what it takes", async () => {
    const bad = async (query: string, status: number, code: string) => {
      const r = await activity(ana.token, query);
      expect(r.status).toBe(status);
      expect(r.data.error!.code).toBe(code);
      expect((r.data.error as { hint?: string }).hint).toBeTruthy();
    };
    await bad("person=999999", 404, "not_found");
    await bad("person=ana", 400, "invalid_query");
    await bad("kind=robots", 400, "invalid_query");
    await bad("limit=0", 400, "invalid_query");
    await bad("limit=lots", 400, "invalid_query");
    await bad("cursor=not-a-cursor", 400, "invalid_cursor");
    expect((await activity(ana.token, "limit=100000")).status).toBe(200);
  });

  test("a page at a time: every change once and in order, even when new ones come in meanwhile", async () => {
    const whole = (await activity(s.adminToken, "limit=200")).data.commits.map((c) => c.commit);
    const seen: string[] = [];
    let cursor: string | null = null;
    let wrote = "";
    do {
      const r: { data: ActivityResponse } = await activity(s.adminToken, `limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...r.data.commits.map((c) => c.commit));
      cursor = r.data.next;
      if (!wrote) wrote = await write(ana.token, "notes", "c.md", "c\n", "Written while someone reads");
    } while (cursor);
    expect(seen).toEqual(whole);
    expect((await activity(s.adminToken, "limit=1")).data.commits[0]!.commit).toBe(wrote);
  });
});

describe("the files of each change", () => {
  test("with files=1, what each change did, the paths the workspace rejects today marked; history gives the same change", async () => {
    await write(ana.token, "notes", "hooks/run.json", "{}\n", "Add a hook config");
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/notes/paths/rejected/hooks/**")).status).toBe(200);
    const [fromActivity] = (await activity(ana.token, "workspace=notes&files=1&limit=1")).data.commits;
    expect(fromActivity!.files).toEqual([{ status: "added", path: "hooks/run.json", mode: "100644", rejected: true }]);
    expect(fromActivity!.filesTotal).toBe(1);
    const [fromHistory] = (await s.call(ana.token, "GET", "/v1/workspaces/notes/history?files=1&limit=1")).data.commits as Commit[];
    expect({ ...fromActivity, workspace: undefined }).toEqual({ ...fromHistory!, workspace: undefined });
    // Without files=1, none
    expect((await activity(ana.token, "workspace=notes&limit=1")).data.commits[0]!.files).toBeUndefined();
    expect((await s.call(s.adminToken, "DELETE", "/v1/workspaces/notes/paths/rejected/hooks/**")).status).toBe(200);
  });

  test("a change of thousands of files brings the first ones and how many there are", async () => {
    const ops = Array.from({ length: 150 }, (_, i) => ({ op: "put", path: `many/f${String(i).padStart(3, "0")}.md`, content: `${i}\n`, baseHash: null }));
    expect((await s.call(bo.token, "POST", "/v1/workspaces/team/changes", { baseCommit: null, message: "Many files", ops })).status).toBe(201);
    const [c] = (await activity(bo.token, "workspace=team&files=1&limit=1")).data.commits;
    expect(c!.files!.length).toBe(100);
    expect(c!.filesTotal).toBe(150);
    expect(c!.files![0]!.path).toBe("many/f000.md");
  });
});

describe("the commit index", () => {
  /** Counts what is asked of the store while `fn` runs */
  async function storeCalls(fn: () => Promise<unknown>): Promise<string[]> {
    const real = s.ctx.repos;
    const calls: string[] = [];
    s.ctx.repos = new Proxy(real, {
      get: (t, k) => {
        const v = Reflect.get(t, k);
        return typeof v === "function" ? (...args: unknown[]) => (calls.push(String(k)), v.apply(t, args)) : v;
      },
    }) as RepoStore;
    try {
      await fn();
    } finally {
      s.ctx.repos = real;
    }
    return calls;
  }

  test("a page is a query: no Git, whatever the filter", async () => {
    const calls = await storeCalls(async () => {
      for (const q of ["", "files=1", `person=${ana.id}`, "kind=agents", "workspace=notes", "archived=1&limit=1"]) expect((await activity(ana.token, q)).status).toBe(200);
    });
    expect(calls).toEqual([]);
  });

  test("listing workspaces takes each one's head and last change from the index, not from Git", async () => {
    let list: Array<{ slug: string; head: string; lastChange: { commit: string; by: { agent: string | null } } }> = [];
    const calls = await storeCalls(async () => {
      list = (await s.call(s.adminToken, "GET", "/v1/workspaces")).data.workspaces;
      expect((await s.call(s.adminToken, "GET", "/v1/admin/workspaces")).status).toBe(200);
    });
    expect(calls).toEqual([]);
    for (const w of list) {
      expect(w.head).toBe((await s.ctx.repos.head(w.slug))!);
      expect(w.lastChange.commit).toBe(w.head);
    }
    const notes = (await s.call(ana.token, "GET", "/v1/workspaces/notes")).data;
    expect(notes.lastChange).toMatchObject({ subject: "Add a hook config", by: { user: { id: ana.id }, agent: null } });
    expect(notes.updatedBy).toBe("Ana");
  });

  test("a workspace the index is behind on is read from Git, so its head is never an old one", async () => {
    s.ctx.db.run("CREATE TEMP TRIGGER no_commits BEFORE INSERT ON commits BEGIN SELECT RAISE(FAIL, 'disk I/O error'); END");
    try {
      const commit = await write(bo.token, "team", "behind.md", "b\n", "While the index is behind");
      const calls = await storeCalls(async () => {
        const team = (await s.call(bo.token, "GET", "/v1/workspaces")).data.workspaces.find((w: { slug: string }) => w.slug === "team");
        expect(team.head).toBe(commit);
        expect(team.lastChange.subject).toBe("While the index is behind");
      });
      expect(calls).toEqual(["head", "log"]);
    } finally {
      s.ctx.db.run("DROP TRIGGER temp.no_commits");
      await s.ctx.history.catchUp("team");
    }
  });

  test("a commit is there before its live event goes out", async () => {
    let found: string[] | null = null;
    const stop = s.ctx.live.bus.listen((e) => {
      if (e.type === "commit" && e.workspace === "notes") found = s.ctx.history.page({ workspaceIds: [s.ctx.workspaces.get("notes")!.id], limit: 1, cursor: null }).slice(0, 1).map((r) => r.commit_id);
    });
    const commit = await write(ana.token, "notes", "live.md", "l\n", "Live");
    stop();
    expect(found!).toEqual([commit]);
  });

  test("when it can't take a commit, the write stands, the activity says the workspace is behind, and it catches up", async () => {
    s.ctx.db.run("CREATE TEMP TRIGGER no_commits BEFORE INSERT ON commits BEGIN SELECT RAISE(FAIL, 'disk I/O error'); END");
    const missed = await write(ana.token, "notes", "missed.md", "m\n", "Missed by the index");
    const behind = (await activity(ana.token)).data;
    expect(behind.indexing).toEqual(["notes"]);
    expect(behind.commits.map((c) => c.commit)).not.toContain(missed);
    s.ctx.db.run("DROP TRIGGER temp.no_commits");
    const next = await write(ana.token, "notes", "next.md", "n\n", "After it");
    const now = (await activity(ana.token, "workspace=notes&limit=2")).data;
    expect(now.indexing).toBeUndefined();
    expect(now.commits.map((c) => c.commit)).toEqual([next, missed]);
  });

  test("while the change log misses a row, the index waits for it, so the commit is still the gate's", async () => {
    s.ctx.db.run("CREATE TEMP TRIGGER no_changes BEFORE INSERT ON changes BEGIN SELECT RAISE(FAIL, 'disk I/O error'); END");
    const unlogged = await write(ana.token, "notes", "unlogged.md", "u\n", "Not in the change log yet", "codex");
    expect((await activity(ana.token)).data.indexing).toEqual(["notes"]);
    s.ctx.db.run("DROP TRIGGER temp.no_changes");
    await write(ana.token, "notes", "logged.md", "l\n", "Logged");
    const c = (await activity(ana.token, "workspace=notes&limit=2")).data.commits.find((x) => x.commit === unlogged)!;
    expect(c.by).toMatchObject({ user: { id: ana.id }, agent: "codex", client: "fontego" });
  });

  test("when the change log missed a row and nobody writes again, a retry rebuilds the row first and then the index", async () => {
    s.ctx.db.run("CREATE TEMP TRIGGER no_changes BEFORE INSERT ON changes BEGIN SELECT RAISE(FAIL, 'disk I/O error'); END");
    const lost = await write(bo.token, "team", "lost.md", "l\n", "Nobody writes after this", "codex");
    s.ctx.db.run("DROP TRIGGER temp.no_changes");
    expect((await activity(bo.token)).data.indexing).toEqual(["team"]);
    await s.ctx.history.retryBehind((slug) => recoverChanges(s.ctx, slug));
    const now = (await activity(bo.token, "workspace=team&limit=1")).data;
    expect(now.indexing).toBeUndefined();
    expect(now.commits[0]).toMatchObject({ commit: lost, by: { user: { id: bo.id }, agent: "codex" } });
  });

  test("a creation that takes over an interrupted one starts with nothing of what that one read", async () => {
    // An import cut short before it was published: its commit is in the index, and its process is gone
    const reservation = s.ctx.workspaces.reserve("restart", {})!;
    await s.ctx.repos.create("restart");
    const admin = s.ctx.users.byEmail("admin@example.org")!;
    const who = { user: { id: admin.id, name: admin.name, email: admin.email }, by: null, client: "test", agent: null };
    const commit = await s.ctx.repos.commit("restart", { parent: null, changes: [{ kind: "put", path: "old.md", bytes: new TextEncoder().encode("o\n"), mode: "100644" }], author: { name: "Admin", email: admin.email }, message: "From the attempt before" });
    await recordCommit(s.ctx, "restart", commit!, null, [{ status: "put", path: "old.md" }], who);
    expect(s.ctx.db.query("SELECT COUNT(*) AS n FROM commits WHERE workspace_id = ?").get(reservation.row.id)).toEqual({ n: 1 });
    s.ctx.workspaces.abandon(reservation.row);
    // Created again, empty this time
    await createWorkspace(s.ctx, "restart", {}, sourceFrom({}), who);
    expect(s.ctx.workspaces.get("restart")!.id).toBe(reservation.row.id);
    expect((await activity(s.adminToken, "workspace=restart")).data).toEqual({ commits: [], next: null });
    // And it is read: the list takes its head from the index
    const calls = await storeCalls(() => s.call(s.adminToken, "GET", "/v1/workspaces"));
    expect(calls).toEqual([]);
  });

  test("a history that no longer matches is read again, without repeating a commit", async () => {
    const before = await allPages(s.adminToken, "workspace=notes", 50);
    s.ctx.db.run("UPDATE commit_index SET head = '0123456789012345678901234567890123456789' WHERE workspace_id = ?", [s.ctx.workspaces.get("notes")!.id]);
    await s.ctx.history.catchUp("notes");
    expect(await allPages(s.adminToken, "workspace=notes", 50)).toEqual(before);
  });

  test("after a start, every workspace counts as behind until the catch-up has checked it", async () => {
    s.restart();
    expect(s.ctx.history.pending()).toEqual(["imported", "notes", "old", "restart", "team"]);
    for (let i = 0; i < 200 && s.ctx.history.pending().length; i++) await Bun.sleep(25);
    expect(s.ctx.history.pending()).toEqual([]);
  });

  test("a database from before: the first start reads every history, and says so until it has", async () => {
    const before = await allPages(s.adminToken, "archived=1", 7);
    // As the migration that brought the index leaves it: its tables, empty, with the columns later migrations added to
    // them (the rest of those migrations stays as it is)
    const indexMigration = MIGRATIONS.find((m) => m.includes("CREATE TABLE commits"))!;
    s.ctx.db.run("DROP TABLE commits; DROP TABLE commit_index");
    s.ctx.db.run(indexMigration);
    for (const later of MIGRATIONS.slice(MIGRATIONS.indexOf(indexMigration) + 1)) {
      for (const alter of later.match(/ALTER TABLE (commits|commit_index) [^;]+;/g) ?? []) s.ctx.db.run(alter);
    }
    s.restart();
    expect(s.ctx.history.pending()).toEqual(["imported", "notes", "old", "restart", "team"]);
    for (let i = 0; i < 200 && s.ctx.history.pending().length; i++) await Bun.sleep(25);
    expect(s.ctx.history.pending()).toEqual([]);
    const after = await allPages(s.adminToken, "archived=1", 7);
    // The same changes, each workspace's in the same order, all newest first. Only changes of different workspaces
    // in the very same second may swap places: nothing tells which came first.
    const lines = (cs: Commit[]) => {
      const by = new Map<string, string[]>();
      for (const c of cs) by.set(c.workspace!, [...(by.get(c.workspace!) ?? []), c.commit]);
      return Object.fromEntries(by);
    };
    expect(lines(after)).toEqual(lines(before));
    expect(after.length).toBe(before.length);
    const dates = after.map((c) => Date.parse(c.date));
    expect(dates).toEqual([...dates].sort((a, b) => b - a));
  });

  test("deleting a workspace takes its commits out", async () => {
    const id = s.ctx.workspaces.get("old")!.id;
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/old", { confirm: "old" })).status).toBe(200);
    expect(s.ctx.db.query("SELECT COUNT(*) AS n FROM commits WHERE workspace_id = ?").get(id)).toEqual({ n: 0 });
    expect(s.ctx.db.query("SELECT COUNT(*) AS n FROM commit_index WHERE workspace_id = ?").get(id)).toEqual({ n: 0 });
  });
});
