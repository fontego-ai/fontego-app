// The paths a workspace protects (only its admins write them) and rejects (nobody writes them), on every write.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let editor: { token: string };
let owner: { token: string }; // an admin of the workspace, not of the server

beforeAll(async () => {
  s = startTestServer();
  editor = s.person("ed@example.org", "Ed");
  owner = s.person("olga@example.org", "Olga");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "team" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/ed@example.org", { role: "editor" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/olga@example.org", { role: "admin" });
  await s.call(s.adminToken, "POST", "/v1/workspaces/team/changes", {
    baseCommit: null,
    ops: [
      { op: "put", path: "AGENTS.md", content: "# How we work\n", baseHash: null },
      { op: "put", path: "notes/a.md", content: "a\n", baseHash: null },
    ],
  });
});
afterAll(() => s.stop());

const hashOf = async (path: string) => (await s.call(s.adminToken, "GET", `/v1/workspaces/team/files/${path}?meta=1`)).data.hash as string;
const put = async (token: string, path: string, content = "x\n", mode?: string) => {
  const current = await s.call(s.adminToken, "GET", `/v1/workspaces/team/files/${path}?meta=1`);
  const baseHash = current.status === 200 ? current.data.hash : null;
  return s.call(token, "POST", "/v1/workspaces/team/changes", { baseCommit: null, ops: [{ op: "put", path, content, baseHash, ...(mode ? { mode } : {}) }] });
};
const del = async (token: string, path: string) => s.call(token, "POST", "/v1/workspaces/team/changes", { baseCommit: null, ops: [{ op: "delete", path, baseHash: await hashOf(path) }] });
const codeOf = (r: { data: any }) => r.data.error?.code ?? r.data.status;

describe("protected paths", () => {
  test("by default a workspace follows the instance's lists", async () => {
    const rules = (await s.call(editor.token, "GET", "/v1/workspaces/team/paths")).data.rules;
    expect(rules).toContainEqual({ kind: "protected", pattern: "**/AGENTS.md", from: "instance" });
    expect(rules).toContainEqual({ kind: "rejected", pattern: "**/.claude/settings*.json", from: "instance" });
  });

  test("only the workspace's admins write, delete or move them; the error names the path and the rule", async () => {
    const r = await put(editor.token, "AGENTS.md", "# Mine now\n");
    expect(r.status).toBe(422);
    expect(r.data.error).toMatchObject({ code: "path_protected", details: { path: "AGENTS.md", pattern: "**/AGENTS.md" } });
    expect(r.data.error.hint).toContain("fontego workspace paths team");
    expect(codeOf(await put(editor.token, "docs/team/agents.md"))).toBe("path_protected"); // any folder, any case
    expect(codeOf(await put(editor.token, ".claude/skills/x/SKILL.md"))).toBe("path_protected");
    expect(codeOf(await del(editor.token, "AGENTS.md"))).toBe("path_protected");
    const move = await s.call(editor.token, "POST", "/v1/workspaces/team/changes", { baseCommit: null, ops: [{ op: "move", from: "notes/a.md", to: "CLAUDE.md", baseHash: await hashOf("notes/a.md") }] });
    expect(codeOf(move)).toBe("path_protected");
    // Nothing of a refused change set is written.
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/team/files/notes/a.md")).status).toBe(200);

    expect((await put(owner.token, "AGENTS.md", "# How we work, v2\n")).status).toBe(201);
    expect((await put(editor.token, "notes/b.md")).status).toBe(201);
  });
});

describe("rejected paths", () => {
  test("nobody writes them, admins included, in any folder and any case", async () => {
    for (const path of [".claude/settings.json", ".claude/settings.local.json", "sub/.mcp.json", ".MCP.json", ".opencode/plugins/x.js"]) {
      const r = await put(s.adminToken, path, "{}\n");
      expect([path, r.status, r.data.error.code]).toEqual([path, 422, "path_rejected"]);
    }
    expect((await put(s.adminToken, "notes/.claude.md")).status).toBe(201);
  });

  test("by default, also the files that make other agents, npm, Yarn or Bun run code from a folder (2026-11-28)", async () => {
    for (const path of [".codex/config.toml", "app/.codex/config.toml", ".gemini/settings.json", "bunfig.toml", "tools/BunFig.toml",
      ".cursor/hooks.json", ".github/hooks/guard.json", ".roo/mcp.json", ".kiro/settings/mcp.json", ".amazonq/mcp.json", ".amazonq/default.json", ".npmrc", "web/.npmrc", ".yarnrc.yml"]) {
      const r = await put(s.adminToken, path, "x = 1\n");
      expect([path, r.status, r.data.error.code]).toEqual([path, 422, "path_rejected"]);
    }
    // Only those files: the rest of those folders are content
    expect((await put(s.adminToken, ".codex/notes.md")).status).toBe(201);
    expect((await put(s.adminToken, "docs/bunfig.toml.md")).status).toBe(201);
    expect((await put(s.adminToken, ".github/hooks/README.md")).status).toBe(201);
    expect((await put(s.adminToken, ".kiro/steering/notes.md")).status).toBe(201);
  });

  test("a symlink can't bring one in from an ordinary folder", async () => {
    await put(s.adminToken, "stuff/settings.json", "{}\n");
    expect(codeOf(await put(s.adminToken, ".claude", "stuff", "120000"))).toBe("path_rejected");
    expect(codeOf(await put(editor.token, "notes/link", "a.md", "120000"))).toBe("committed");
  });

  test("one already in a workspace is never handed to sync; an admin can delete it, an editor can't", async () => {
    await s.call(s.adminToken, "PUT", "/v1/admin/settings/paths.rejected", { value: [] });
    expect((await put(s.adminToken, ".mcp.json", "{}\n")).status).toBe(201);
    await s.call(s.adminToken, "DELETE", "/v1/admin/settings/paths.rejected");
    const synced = (await s.call(editor.token, "GET", "/v1/workspaces/team/sync")).data.changes.map((c: any) => c.path);
    expect(synced).toContain("AGENTS.md");
    expect(synced).not.toContain(".mcp.json");
    expect((await s.call(editor.token, "GET", "/v1/workspaces/team/files/.mcp.json")).status).toBe(200); // reading it is fine
    expect(codeOf(await del(editor.token, ".mcp.json"))).toBe("path_protected");
    expect((await del(s.adminToken, ".mcp.json")).status).toBe(201);
  });
});

describe("changing a workspace's lists", () => {
  test("its admins protect and unprotect; the workspace gets its own list, starting from the instance's", async () => {
    const r = await s.call(owner.token, "PUT", "/v1/workspaces/team/paths/protected/private/**");
    expect(r.data.rules).toContainEqual({ kind: "protected", pattern: "private/**", from: "workspace" });
    expect(r.data.rules).toContainEqual({ kind: "protected", pattern: "**/AGENTS.md", from: "workspace" });
    expect(r.data.rules).toContainEqual({ kind: "rejected", pattern: "**/.mcp.json", from: "instance" });
    expect(codeOf(await put(editor.token, "private/plan.md"))).toBe("path_protected");
    await s.call(owner.token, "DELETE", "/v1/workspaces/team/paths/protected/private/**");
    expect((await put(editor.token, "private/plan.md")).status).toBe(201);
    expect((await s.call(owner.token, "PUT", "/v1/workspaces/team/paths/protected/a/**b")).data.error.code).toBe("invalid_pattern");
    expect((await s.call(editor.token, "PUT", "/v1/workspaces/team/paths/protected/x/**")).status).toBe(403);
  });

  test("rejected paths take a server admin", async () => {
    const r = await s.call(owner.token, "PUT", "/v1/workspaces/team/paths/rejected/**/*.exe");
    expect(r.status).toBe(403);
    expect(r.data.error.message).toContain("server admin");
    expect((await s.call(owner.token, "DELETE", "/v1/workspaces/team/paths?kind=rejected")).status).toBe(403);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/team/paths/rejected/**/*.exe");
    expect(codeOf(await put(s.adminToken, "tools/x.exe"))).toBe("path_rejected");
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/team/paths/rejected/**/.mcp.json");
    expect((await put(s.adminToken, ".mcp.json", "{}\n")).status).toBe(201);
  });

  test("reset goes back to the instance's lists, which follow the instance's settings", async () => {
    const back = (await s.call(owner.token, "DELETE", "/v1/workspaces/team/paths?kind=protected")).data.rules;
    expect(back.filter((r: any) => r.kind === "protected").every((r: any) => r.from === "instance")).toBe(true);
    expect(back.filter((r: any) => r.kind === "rejected").every((r: any) => r.from === "workspace")).toBe(true);
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/team/paths");
    await s.call(s.adminToken, "PUT", "/v1/admin/settings/paths.protected", { value: "docs/**, **/AGENTS.md" });
    expect((await s.call(editor.token, "GET", "/v1/workspaces/team/paths")).data.rules.filter((r: any) => r.kind === "protected").map((r: any) => r.pattern)).toEqual([
      "docs/**",
      "**/AGENTS.md",
    ]);
    expect(codeOf(await put(editor.token, "docs/x.md"))).toBe("path_protected");
    expect((await put(editor.token, ".claude/skills/y/SKILL.md")).status).toBe(201);
    await s.call(s.adminToken, "DELETE", "/v1/admin/settings/paths.protected");
  });

  test("an archived workspace's lists stay as they were", async () => {
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/team/archived");
    expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/team/paths/protected/x/**")).data.error.code).toBe("archived");
    await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/team/archived");
  });
});

describe("names another file system opens otherwise, and patterns that would take long (2026-11-28)", () => {
  let t: TestServer;
  let ed: { token: string };
  let ad: { token: string };
  beforeAll(async () => {
    t = startTestServer();
    ed = t.person("ed@example.org", "Ed");
    ad = t.person("ada@example.org", "Ada");
    await t.call(t.adminToken, "POST", "/v1/workspaces", { slug: "w" });
    await t.call(t.adminToken, "PUT", "/v1/workspaces/w/members/ed@example.org", { role: "editor" });
    await t.call(t.adminToken, "PUT", "/v1/workspaces/w/members/ada@example.org", { role: "admin" });
  });
  afterAll(() => t.stop());
  const write = (token: string, path: string) => t.call(token, "POST", "/v1/workspaces/w/changes", { baseCommit: null, ops: [{ op: "put", path, content: "{}\n", baseHash: null }] });

  test("a Windows short name can't stand for a protected or rejected folder: none is taken", async () => {
    // On a Windows machine with short names, CLAUDE~1 opens .claude, MCP~1.JSO opens .mcp.json
    for (const path of ["CLAUDE~1/settings.json", "MCP~1.JSO", "AGENTS~1.MD"]) {
      const r = await write(ed.token, path);
      expect([path, r.status, r.data.error.code]).toEqual([path, 400, "invalid_path"]);
    }
  });

  test("a name Windows or macOS opens as a protected or rejected one counts as that one", async () => {
    for (const [path, code] of [
      [".github/ınstructions/a.md", "path_protected"], // Windows upcases ı to I
      [".cl‌aude/settings.json", "path_rejected"], // HFS+ skips the invisible character
      ["docs/AGENTS.md.", "path_protected"], // Windows drops the trailing dot
    ] as const) {
      const r = await write(ed.token, path);
      expect([path, r.status, r.data.error?.code]).toEqual([path, 422, code]);
    }
    // The rejected list binds a workspace's admins too
    const admin = await write(ad.token, ".claude/settıngs.json");
    expect([admin.status, admin.data.error?.code]).toEqual([422, "path_rejected"]);
  });

  test("a workspace's admin can't make every write slow (one pattern froze the server 17 s), nor keep endless lists", async () => {
    expect((await t.call(ad.token, "PUT", "/v1/workspaces/w/paths/protected/*a*a*a*a*a*a*a*a*a*ab")).status).toBe(200);
    const t0 = performance.now();
    expect((await write(ed.token, "a".repeat(250))).status).toBe(201);
    expect(performance.now() - t0).toBeLessThan(2000);
    for (let i = 0; i < 199; i++) await t.call(ad.token, "PUT", `/v1/workspaces/w/paths/protected/p${i}/**`);
    const more = await t.call(ad.token, "PUT", "/v1/workspaces/w/paths/protected/one-more/**");
    expect([more.status, more.data.error.code]).toEqual([409, "too_many_patterns"]);
  }, 30_000);
});

describe("the union list: both additions kept (2026-11-29)", () => {
  let t: TestServer;
  let ed: { token: string; id: number };
  let ad: { token: string; id: number };
  const LOG = "# Notes\n\n- first\n";
  beforeAll(async () => {
    t = startTestServer();
    ed = t.person("ed@example.org", "Ed");
    ad = t.person("ad@example.org", "Ad");
    await t.call(t.adminToken, "POST", "/v1/workspaces", { slug: "w" });
    await t.call(t.adminToken, "PUT", "/v1/workspaces/w/members/ed@example.org", { role: "editor" });
    await t.call(t.adminToken, "PUT", "/v1/workspaces/w/members/ad@example.org", { role: "admin" });
    await t.call(ad.token, "PUT", "/v1/workspaces/w/files/notas/log.md", { content: LOG });
  });
  afterAll(() => t.stop());
  const rules = async () => (await t.call(ed.token, "GET", "/v1/workspaces/w/paths")).data.rules.filter((r: any) => r.kind === "union");
  const append = (token: string, text: string, baseHash: string) =>
    t.call(token, "POST", "/v1/workspaces/w/changes", { baseCommit: null, ops: [{ op: "put", path: "notas/log.md", content: LOG + text, baseHash }] });

  test("empty by default; the workspace's admins change it, not its editors", async () => {
    expect(await rules()).toEqual([]);
    expect((await t.call(ed.token, "PUT", "/v1/workspaces/w/paths/union/notas/**")).status).toBe(403);
    const r = await t.call(ad.token, "PUT", "/v1/workspaces/w/paths/union/notas/**");
    expect(r.status).toBe(200);
    expect(r.data.rules).toContainEqual({ kind: "union", pattern: "notas/**", from: "workspace" });
    // Adding it changes nothing of the other lists: they still follow the instance's
    expect(r.data.rules).toContainEqual({ kind: "protected", pattern: "**/AGENTS.md", from: "instance" });
  });

  test("there, two people adding at the end at once both keep theirs, the one already there first", async () => {
    const base = (await t.call(ed.token, "GET", "/v1/workspaces/w/files/notas/log.md?meta=1")).data.hash as string;
    expect((await append(ad.token, "- Daniel's\n", base)).status).toBe(201);
    const r = await append(ed.token, "- Joel's\n", base);
    expect([r.status, r.data.changes[0].merged]).toEqual([201, true]);
    expect((await t.call(ed.token, "GET", "/v1/workspaces/w/files/notas/log.md")).data).toBe(`${LOG}- Daniel's\n- Joel's\n`);
  });

  test("resetting the protected and rejected lists leaves it; resetting it empties it, and it clashes again", async () => {
    await t.call(t.adminToken, "DELETE", "/v1/workspaces/w/paths");
    expect(await rules()).toHaveLength(1);
    expect((await t.call(ad.token, "DELETE", "/v1/workspaces/w/paths?kind=union")).status).toBe(200);
    expect(await rules()).toEqual([]);
    const now = (await t.call(ed.token, "GET", "/v1/workspaces/w/files/notas/log.md?meta=1")).data.hash as string;
    const text = (await t.call(ed.token, "GET", "/v1/workspaces/w/files/notas/log.md")).data as string;
    await t.call(ad.token, "POST", "/v1/workspaces/w/changes", { baseCommit: null, ops: [{ op: "put", path: "notas/log.md", content: `${text}- one\n`, baseHash: now }] });
    const r = await t.call(ed.token, "POST", "/v1/workspaces/w/changes", { baseCommit: null, ops: [{ op: "put", path: "notas/log.md", content: `${text}- two\n`, baseHash: now }] });
    expect([r.status, r.data.error.code]).toEqual([409, "conflict"]);
  });
});

describe("what a refusal says to whom (2026-11-29)", () => {
  let t: TestServer;
  let ed: { token: string; id: number };
  let ad: { token: string; id: number };
  beforeAll(async () => {
    t = startTestServer();
    ed = t.person("ed@example.org", "Ed");
    ad = t.person("ad@example.org", "Ad");
    await t.call(t.adminToken, "POST", "/v1/workspaces", { slug: "w" });
    await t.call(t.adminToken, "PUT", "/v1/workspaces/w/members/ed@example.org", { role: "editor" });
    await t.call(t.adminToken, "PUT", "/v1/workspaces/w/members/ad@example.org", { role: "admin" });
  });
  afterAll(() => t.stop());
  const write = (token: string, path: string) => t.call(token, "PUT", `/v1/workspaces/w/files/${path}`, { content: "x\n" });

  test("an editor, through a token or not, is told to ask an admin; an admin's token, to sign in as themselves", async () => {
    for (const token of [ed.token, t.token(ed.id, { access: "write" })]) {
      const r = await write(token, "AGENTS.md");
      expect([r.data.error.code, r.data.error.hint]).toEqual(["path_protected", `It matches "**/AGENTS.md" (fontego workspace paths w). Ask an admin of the workspace to make this change.`]);
    }
    const r = await write(t.token(ad.id, { access: "write" }), "AGENTS.md");
    expect(r.data.error.hint).toContain("A token never writes a protected path, not even an admin's: make this change signed in as yourself");
  });

  test("a rejected path says it is rejected, not why the instance's default rejects its own", async () => {
    await t.call(t.adminToken, "PUT", "/v1/workspaces/w/paths/rejected/webapp/**");
    const r = await write(ad.token, "webapp/page.tsx");
    expect([r.data.error.code, r.data.error.message]).toEqual(["path_rejected", `webapp/page.tsx can't be written in "w": nobody writes the paths it rejects, and nobody who syncs it gets them.`]);
    expect(r.data.error.message).not.toContain("run code");
  });
});
