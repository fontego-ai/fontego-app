// Writing one file without a copy of the workspace: write, delete, move. Each names the version it starts from, so
// a stale write fails instead of overwriting, and every rule that holds for sync holds here.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string };
let carl: { token: string };

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  carl = s.person("carl@example.org", "Carl");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "notes" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/notes/members/ana@example.org", { role: "editor" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/notes/members/carl@example.org", { role: "reader" });
});
afterAll(() => s.stop());

const write = (token: string, path: string, body: object, headers: Record<string, string> = {}) =>
  fetch(`${s.url}/v1/workspaces/notes/files/${path}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, data: (await res.json()) as any }));
const read = async (path: string) => (await s.call(ana.token, "GET", `/v1/workspaces/notes/files/${path}`)).data as string;
const hashOf = async (path: string) => (await s.call(ana.token, "GET", `/v1/workspaces/notes/files/${path}?meta=1`)).data.hash as string;

describe("writing one file", () => {
  test("without a base, only a new file; the answer gives its hash for the next edit", async () => {
    const r = await write(ana.token, "plan.md", { content: "# Plan\n\n- one\n\n- two\n" }, { "fontego-agent": "claude-code" });
    expect(r.status).toBe(201);
    expect(r.data.changes).toEqual([{ status: "put", path: "plan.md", hash: await hashOf("plan.md") }]);
    const again = await write(ana.token, "plan.md", { content: "# Other\n" });
    expect(again.status).toBe(409);
    expect(again.data.error.message).toContain("Nothing was written.");
    expect(again.data.error.hint).toContain("fontego cat notes plan.md --json");
    expect(await read("plan.md")).toBe("# Plan\n\n- one\n\n- two\n");
  });

  test("the same content again changes nothing", async () => {
    const r = await write(ana.token, "plan.md", { content: "# Plan\n\n- one\n\n- two\n", baseHash: await hashOf("plan.md") });
    expect([r.status, r.data.status]).toEqual([200, "unchanged"]);
  });

  test("an edit of a version that changed meanwhile is merged when it can be, refused when it can't", async () => {
    const base = await hashOf("plan.md");
    await write(s.adminToken, "plan.md", { content: "# Plan\n\n- one, by the admin\n\n- two\n", baseHash: base });
    const merged = await write(ana.token, "plan.md", { content: "# Plan\n\n- one\n\n- two, by Ana\n", baseHash: base });
    expect(merged.status).toBe(201);
    expect(merged.data.changes[0].merged).toBe(true);
    expect(await read("plan.md")).toBe("# Plan\n\n- one, by the admin\n\n- two, by Ana\n");
    const clash = await write(ana.token, "plan.md", { content: "# Plan\n\n- uno\n\n- two, by Ana\n", baseHash: base });
    expect(clash.status).toBe(409);
    expect(clash.data.error.hint).toContain("Read it again");
    expect(clash.data.error.details.conflicts[0]).toMatchObject({ path: "plan.md", reason: "merge" });
  });

  test("binary content, and the rules of every write: secrets, protected and rejected paths, readers", async () => {
    expect((await write(ana.token, "logo.bin", { contentBase64: Buffer.from([0, 255, 1]).toString("base64") })).status).toBe(201);
    expect((await write(ana.token, "both.md", { content: "x", contentBase64: "eA==" })).data.error.code).toBe("invalid_op");
    expect((await write(ana.token, ".env", { content: "API_KEY=1\n" })).data.error.code).toBe("secret_file");
    // Whatever its case: on macOS and Windows it is the same file
    expect((await write(ana.token, "app/.ENV", { content: "API_KEY=1\n" })).data.error.code).toBe("secret_file");
    expect((await write(ana.token, "AGENTS.md", { content: "# Mine\n" })).data.error.code).toBe("path_protected");
    expect((await write(s.adminToken, ".mcp.json", { content: "{}\n" })).data.error.code).toBe("path_rejected");
    expect((await write(carl.token, "carl.md", { content: "hi\n" })).status).toBe(403);
    expect((await write(ana.token, "bad%01name.md", { content: "x" })).data.error.code).toBe("invalid_path");
  });

  test("the change log says who wrote it and from which agent; the commit says it too", async () => {
    const changes = (await s.call(s.adminToken, "GET", "/v1/admin/audit/changes?workspace=notes")).data.changes;
    const first = changes.at(-1);
    expect(first).toMatchObject({ user: "ana@example.org", agent: "claude-code", files: 1 });
    const log = (await s.call(ana.token, "GET", "/v1/workspaces/notes/history?path=plan.md")).data.commits;
    expect(log.at(-1).message).toContain("Write plan.md");
  });
});

describe("deleting and moving one file", () => {
  test("rm needs the version it deletes; a stale one deletes nothing", async () => {
    const r = await s.call(ana.token, "DELETE", "/v1/workspaces/notes/files/logo.bin", {});
    expect([r.status, r.data.error.code]).toEqual([400, "base_required"]);
    expect(r.data.error.hint).toContain("fontego cat notes logo.bin --json");
    const stale = await s.call(ana.token, "DELETE", "/v1/workspaces/notes/files/plan.md", { baseHash: "0".repeat(40) });
    expect(stale.status).toBe(409);
    expect(await read("plan.md")).toContain("by Ana");
    const ok = await s.call(ana.token, "DELETE", "/v1/workspaces/notes/files/logo.bin", { baseHash: await hashOf("logo.bin") });
    expect(ok.data.changes).toEqual([{ status: "delete", path: "logo.bin" }]);
    expect((await s.call(ana.token, "GET", "/v1/workspaces/notes/files/logo.bin")).status).toBe(404);
  });

  test("mv to a free name; not over another file, nor onto a protected path", async () => {
    await write(ana.token, "other.md", { content: "other\n" });
    const over = await s.call(ana.token, "POST", "/v1/workspaces/notes/move", { from: "plan.md", to: "other.md", baseHash: await hashOf("plan.md") });
    expect([over.status, over.data.error.hint]).toEqual([409, "Move it to another name, or delete that file first."]);
    const protectedTo = await s.call(ana.token, "POST", "/v1/workspaces/notes/move", { from: "plan.md", to: "CLAUDE.md", baseHash: await hashOf("plan.md") });
    expect(protectedTo.data.error.code).toBe("path_protected");
    const moved = await s.call(ana.token, "POST", "/v1/workspaces/notes/move", { from: "plan.md", to: "plans/2026.md", baseHash: await hashOf("plan.md"), message: "File the plan" });
    expect(moved.status).toBe(201);
    expect(moved.data.changes.map((c: any) => [c.status, c.path])).toEqual([
      ["delete", "plan.md"],
      ["put", "plans/2026.md"],
    ]);
    expect((await s.call(ana.token, "GET", "/v1/workspaces/notes/history?path=plans/2026.md")).data.commits[0].message).toContain("File the plan");
  });

  test("an archived workspace takes none of them", async () => {
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/notes/archived");
    expect((await write(ana.token, "late.md", { content: "x\n" })).data.error.code).toBe("archived");
    expect((await s.call(ana.token, "POST", "/v1/workspaces/notes/move", { from: "other.md", to: "o.md", baseHash: await hashOf("other.md") })).data.error.code).toBe("archived");
    await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/notes/archived");
  });
});
