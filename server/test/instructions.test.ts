// A workspace's instructions for agents: the files its admins name for any agent to read before working in it. They
// come with the workspace, only its admins change the list, and naming a file protects it, so what agents are told
// to read is written by the workspace's admins only (workspaces/instructions.ts, paths.ts).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let olga: { token: string; id: number }; // an admin of the workspace, not of the server
let ed: { token: string; id: number }; // an editor

beforeAll(async () => {
  s = startTestServer();
  olga = s.person("olga@example.org", "Olga");
  ed = s.person("ed@example.org", "Ed");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "team" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/olga@example.org", { role: "admin" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/members/ed@example.org", { role: "editor" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/team/files/guide/start.md", { content: "# Start here\n" });
});
afterAll(() => s.stop());

const name = (token: string, instructions: string | string[]) => s.call(token, "PATCH", "/v1/workspaces/team", { instructions });
const put = async (token: string, path: string, content = "x\n") => {
  const now = await s.call(s.adminToken, "GET", `/v1/workspaces/team/files/${path}?meta=1`);
  return s.call(token, "PUT", `/v1/workspaces/team/files/${path}`, { content, ...(now.status === 200 ? { baseHash: now.data.hash } : {}) });
};

describe("a workspace's instructions for agents", () => {
  test("its admins name them, in order; everyone who reads the workspace gets them with it", async () => {
    expect((await s.call(ed.token, "GET", "/v1/workspaces/team")).data.instructions).toEqual([]);
    const r = await name(olga.token, "guide/start.md, AGENTS.md,  Guide/Start.md ");
    expect(r.status).toBe(200);
    expect(r.data.instructions).toEqual(["guide/start.md", "AGENTS.md"]);
    expect((await s.call(ed.token, "GET", "/v1/workspaces/team")).data.instructions).toEqual(["guide/start.md", "AGENTS.md"]);
    const listed = (await s.call(ed.token, "GET", "/v1/workspaces")).data.workspaces.find((w: { slug: string }) => w.slug === "team");
    expect(listed.instructions).toEqual(["guide/start.md", "AGENTS.md"]);
    expect((await name(olga.token, ["AGENTS.md", "guide/start.md"])).data.instructions).toEqual(["AGENTS.md", "guide/start.md"]);
  });

  test("naming a file protects it, whatever the workspace's lists say; the error says why", async () => {
    await name(olga.token, "guide/start.md");
    const r = await put(ed.token, "guide/start.md", "# Do as I say\n");
    expect(r.status).toBe(422);
    expect(r.data.error.code).toBe("path_protected");
    expect(r.data.error.hint).toContain("instructions for agents");
    const base = (await s.call(ed.token, "GET", "/v1/workspaces/team/files/guide/start.md?meta=1")).data.hash;
    expect((await s.call(ed.token, "DELETE", "/v1/workspaces/team/files/guide/start.md", { baseHash: base })).status).toBe(422);
    expect((await put(ed.token, "GUIDE/Start.md")).status).toBe(422); // any case, as on macOS and Windows
    expect((await put(ed.token, "guide/other.md")).status).toBe(201); // only the file named
    const rules = (await s.call(ed.token, "GET", "/v1/workspaces/team/paths")).data.rules;
    expect(rules).toContainEqual({ kind: "protected", pattern: "guide/start.md", from: "instructions" });

    // Its admins write it; a token of theirs never does, as with any protected path.
    expect((await put(olga.token, "guide/start.md", "# Start here, v2\n")).status).toBe(201);
    const token = s.token(olga.id, { workspaces: ["team"], access: "write" });
    expect((await put(token, "guide/start.md", "# v3\n")).data.error.code).toBe("path_protected");

    // Taken off the list, it is a file like any other.
    await name(olga.token, "");
    expect((await put(ed.token, "guide/start.md", "# Ed's now\n")).status).toBe(201);
  });

  test("only the workspace's admins change the list, never through a token", async () => {
    expect((await name(ed.token, "notes.md")).status).toBe(403);
    const token = s.token(olga.id, { workspaces: ["team"], access: "write" });
    expect((await name(token, "notes.md")).status).toBe(403);
    expect((await s.call(ed.token, "GET", "/v1/workspaces/team")).data.instructions).toEqual([]);
  });

  test("a list that isn't one is refused, with what is wrong", async () => {
    for (const [given, says] of [
      ["guide/*.md", "names a pattern"],
      [".git/config", ".git"],
      ["a.md, b.md, c.md, d.md, e.md, f.md", "5 at most"],
    ] as const) {
      const r = await name(olga.token, given);
      expect([given, r.status]).toEqual([given, 400]);
      expect(JSON.stringify(r.data.error)).toContain(says);
    }
  });

  test("the MCP tells every agent about them, and workspace_info gives them", async () => {
    await name(olga.token, "guide/start.md");
    const c = new Client({ name: "test-client", version: "1.0.0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${s.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${ed.token}` } } }));
    try {
      expect(c.getInstructions()).toContain("its instructions, in workspace_info");
      const r = (await c.callTool({ name: "workspace_info", arguments: { workspace: "team" } })) as { structuredContent: { instructions: string[] }; content: Array<{ text: string }> };
      expect(r.structuredContent.instructions).toEqual(["guide/start.md"]);
      expect(r.content.map((b) => b.text).join("")).toContain("instructions for agents: guide/start.md");
    } finally {
      await c.close();
    }
  });
});
