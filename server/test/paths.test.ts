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
