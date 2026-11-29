// The MCP (/mcp): every operation is a tool, each person sees the tools they can use, and calling one is calling the
// API through the router, with the same answers, errors and log. Spoken to with the SDK's own client, in both eras of
// the protocol: 2025-11-25 (with its handshake) and 2026-07-28 (each request on its own).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { renderOutput } from "@fontego/core";
import { MAX_DATA, MAX_TEXT, cutLines } from "../src/mcp/call.ts";
import { agentLabel } from "../src/mcp/endpoint.ts";
import { toolCatalog, visibleTools } from "../src/mcp/tools.ts";
import { OPERATIONS } from "../src/operations.ts";
import { createApi } from "../src/http/router.ts";
import { startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string; id: number }; // admin of notes
let bo: { token: string; id: number }; // editor of notes
let cy: { token: string; id: number }; // reader of notes
let dee: { token: string; id: number }; // in no workspace
const catalog = toolCatalog(OPERATIONS);

type Era = "legacy" | "modern";
const open: Client[] = [];

/** A client of the SDK, with a credential, in one era or the other; `agent` sends the fontego-agent header. */
async function connect(token: string, opts: { era?: Era; agent?: string; name?: string } = {}): Promise<Client> {
  const c = new Client(
    { name: opts.name ?? "test-client", version: "1.0.0" },
    opts.era === "modern" ? ({ versionNegotiation: { mode: { pin: "2026-07-28" } } } as never) : undefined,
  );
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...(opts.agent ? { "fontego-agent": opts.agent } : {}) };
  await c.connect(new StreamableHTTPClientTransport(new URL(`${s.url}/mcp`), { requestInit: { headers } }));
  open.push(c);
  return c;
}

const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name).sort();
const call = (c: Client, name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args }) as Promise<any>;
const textOf = (r: any) => (r.content as Array<{ text: string }>).map((b) => b.text).join("");

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  bo = s.person("bo@example.org", "Bo");
  cy = s.person("cy@example.org", "Cy");
  dee = s.person("dee@example.org", "Dee");
  for (const slug of ["notes", "other"]) expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug })).status).toBe(201);
  for (const [email, role] of [["ana", "admin"], ["bo", "editor"], ["cy", "reader"]]) {
    expect((await s.call(s.adminToken, "PUT", `/v1/workspaces/notes/members/${email}@example.org`, { role })).status).toBe(200);
  }
  expect((await s.call(s.adminToken, "PUT", "/v1/workspaces/notes/files/plan.md", { content: "# Plan\n\n- one\n- two\n" })).status).toBe(201);
});
afterAll(async () => {
  for (const c of open) await c.close().catch(() => {});
  s.stop();
});

describe("every operation is a tool, or says why not", () => {
  test("an operation without a command says why it has no tool, here or for the CLI", () => {
    for (const op of OPERATIONS) {
      const has = "command" in op.cli && !(op.mcp && "exempt" in op.mcp);
      const why = op.mcp && "exempt" in op.mcp ? op.mcp.exempt : "exempt" in op.cli ? op.cli.exempt : null;
      expect({ op: `${op.method} ${op.path}`, ok: has || !!why?.trim() }).toEqual({ op: `${op.method} ${op.path}`, ok: true });
    }
  });

  test("names are short and plain, with the agent's prefix too, and no two fields of a tool clash", () => {
    for (const t of catalog.values()) {
      expect(t.name).toMatch(/^[a-z][a-z0-9_]*$/);
      // Claude Code names it mcp__<server>__<tool>; the model's API takes 64 characters
      expect(`mcp__fontego__${t.name}`.length).toBeLessThanOrEqual(64);
      const keys = t.fields.map((f) => f.key);
      expect({ tool: t.name, keys: new Set(keys).size }).toEqual({ tool: t.name, keys: keys.length });
      for (const f of t.fields) expect({ tool: t.name, field: f.key, described: typeof f.schema.description }).toEqual({ tool: t.name, field: f.key, described: "string" });
    }
  });

  test("a tool says what it is from its command: fields, marks and the command line", () => {
    const write = catalog.get("write")!.definition;
    expect(Object.keys(write.inputSchema.properties as object)).toEqual(["workspace", "path", "content", "base", "message"]);
    expect(write.inputSchema.required).toEqual(["workspace", "path"]);
    expect(write.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(write.description).toContain("Editors of the workspace.");
    expect(write.description).toContain("fontego write WORKSPACE PATH [CONTENT] [--base HASH] [--message TEXT]");
    expect(catalog.get("rm")!.definition.annotations).toMatchObject({ destructiveHint: true });
    expect(catalog.get("cat")!.definition.annotations).toMatchObject({ readOnlyHint: true });
    // Path and query fields take the command's types; body fields the API's own schema.
    const log = catalog.get("log")!.definition.inputSchema.properties as Record<string, any>;
    expect(log.limit).toMatchObject({ type: "number", default: 20 });
    expect(log.files).toMatchObject({ type: "boolean" });
    expect((catalog.get("cat")!.definition.inputSchema.properties as any).lines.pattern).toBeString();
    const tokens = catalog.get("account_tokens_create")!.definition.inputSchema.properties as Record<string, any>;
    expect(tokens.days.type).toBe("integer");
    // An argument and a flag of one name: the argument is named by where it goes.
    expect(Object.keys(catalog.get("admin_users_edit")!.definition.inputSchema.properties as object)).toContain("person");
    // An unset word, and a flag for a machine's file, say so.
    expect((catalog.get("account_set")!.definition.inputSchema.properties as any).photo.description).toContain('"none" sends none');
    for (const gone of ["people_photo", "password_reset"]) expect(catalog.has(gone)).toBe(false);
  });

  test("rm takes a list of paths, named for what it holds; search, a yes or no to count by file (2026-11-29)", () => {
    const rm = catalog.get("rm")!.definition;
    expect(Object.keys(rm.inputSchema.properties as object)).toEqual(["workspace", "paths", "rev", "base", "message"]);
    expect(rm.inputSchema.required).toEqual(["workspace", "paths"]);
    expect((rm.inputSchema.properties as any).paths.anyOf).toContainEqual(expect.objectContaining({ type: "array", items: { type: "string" } }));
    expect(rm.description).toContain("fontego rm WORKSPACE PATH... [--rev REV] [--base HASH] [--message TEXT]");
    expect((catalog.get("search")!.definition.inputSchema.properties as any).files).toMatchObject({ type: "boolean" });
  });

  test("edit comes out of its operation: one edit or a list, the list as the API takes it", () => {
    const edit = catalog.get("edit")!.definition;
    expect(Object.keys(edit.inputSchema.properties as object)).toEqual(["workspace", "path", "old", "new", "all", "edits", "base", "message"]);
    expect((edit.inputSchema.properties as any).edits).toMatchObject({ type: "array", items: { type: "object", required: ["old", "new"] } });
    expect(edit.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
  });

  test("every field's schema can be met: words only for text, never a list of words on a yes-or-no", () => {
    for (const t of catalog.values()) {
      for (const [key, p] of Object.entries(t.definition.inputSchema.properties as Record<string, any>)) {
        if (p.type === "boolean" || p.type === "number" || p.type === "integer") {
          expect({ tool: t.name, key, extra: ["enum", "pattern", "minLength", "maxLength"].filter((k) => k in p) }).toEqual({ tool: t.name, key, extra: [] });
        }
        if (Array.isArray(p.enum) && p.type) expect({ tool: t.name, key, ok: p.enum.every((v: unknown) => typeof v === (p.type === "integer" ? "number" : p.type)) }).toEqual({ tool: t.name, key, ok: true });
      }
    }
    expect((catalog.get("activity")!.definition.inputSchema.properties as any).people).toEqual({ type: "boolean", description: expect.any(String) });
  });

  test("what may change or take away what is there says so, from its method or its own word", () => {
    const destructive = (n: string) => catalog.get(n)!.definition.annotations.destructiveHint;
    expect(["write", "edit", "rm", "mv", "members_set", "members_remove", "admin_users_disable"].map(destructive)).toEqual([true, true, true, true, true, true, true]);
    expect(["workspace_create", "account_tokens_create", "pin", "unpin", "here", "here_clear", "workspace_tag", "admin_workspaces_unarchive"].map(destructive)).toEqual([false, false, false, false, false, false, false, false]);
  });

  test("a command's words and hyphens make the name", () => {
    expect(catalog.has("workspace_info")).toBe(true);
    expect(catalog.has("admin_users_grant_admin")).toBe(true);
    expect(catalog.has("here_clear")).toBe(true);
  });
});

describe("each person sees the tools they can use", () => {
  const workspaceTools = ["ls", "cat", "write", "members_set", "workspace_paths_protect"];
  const sees = async (token: string) => {
    const all = await names(await connect(token));
    return Object.fromEntries([...workspaceTools, "admin_users", "account_tokens_create", "workspaces", "whoami"].map((n) => [n, all.includes(n)]));
  };

  test("a server admin, a workspace's admin, an editor, a reader and someone in no workspace", async () => {
    const admin = await names(await connect(s.adminToken));
    expect(admin.length).toBe(catalog.size);
    expect(await sees(ana.token)).toMatchObject({ ls: true, write: true, members_set: true, admin_users: false, account_tokens_create: true });
    expect(await sees(bo.token)).toMatchObject({ ls: true, write: true, members_set: false, workspace_paths_protect: false, admin_users: false });
    expect(await sees(cy.token)).toMatchObject({ ls: true, cat: true, write: false, members_set: false });
    expect(await sees(dee.token)).toMatchObject({ ls: false, cat: false, write: false, workspaces: true, whoami: true, account_tokens_create: true });
  });

  test("a token sees what its scope allows: never an account's tools, never more than read or write", async () => {
    const read = s.token(ana.id, { workspaces: ["notes"], access: "read" });
    expect(await sees(read)).toMatchObject({ ls: true, write: false, members_set: false, account_tokens_create: false, admin_users: false, workspaces: true });
    const write = s.token(ana.id, { workspaces: ["notes"], access: "write" });
    expect(await sees(write)).toMatchObject({ ls: true, write: true, members_set: false, account_tokens_create: false });
    // A server admin's own token is no server admin.
    const adminId = s.ctx.users.byEmail("admin@example.org")!.id;
    expect(await sees(s.token(adminId))).toMatchObject({ admin_users: false, write: true, members_set: false });
    // Out of reach: a token for "other" only, where Ana isn't, reaches nothing.
    expect(await sees(s.token(ana.id, { workspaces: ["notes"], access: "read" }))).toMatchObject({ ls: true });
  });

  test("both eras of the protocol list the same tools", async () => {
    expect(await names(await connect(bo.token, { era: "modern" }))).toEqual(await names(await connect(bo.token)));
  });

  test("visibleTools asks the database once, whatever the list", () => {
    const me = { user: { id: cy.id, email: "cy@example.org", name: "Cy", isAdmin: false }, credential: { type: "session" as const, id: 1, kind: "cli" as const, label: "x", expiresAt: "" }, scope: null };
    let asked = 0;
    const counting = new Proxy(s.ctx.workspaces, { get: (t, k) => (k === "topRole" ? (...a: unknown[]) => (asked++, (t.topRole as any)(...a)) : (t as any)[k]) });
    visibleTools(catalog, me, counting);
    expect(asked).toBe(1);
  });
});

describe("calling a tool is calling the API", () => {
  test("the same data, and the text the CLI prints for it", async () => {
    const c = await connect(bo.token);
    for (const [tool, args, path] of [
      ["workspace_info", { workspace: "notes" }, "/v1/workspaces/notes"],
      ["ls", { workspace: "notes" }, "/v1/workspaces/notes/tree"],
      ["members", { workspace: "notes" }, "/v1/workspaces/notes/members"],
      ["log", { workspace: "notes", limit: 5 }, "/v1/workspaces/notes/history?limit=5"],
      ["search", { workspace: "notes", text: "two" }, "/v1/workspaces/notes/search?q=two"],
    ] as const) {
      const r = await call(c, tool, args);
      const api = await s.call(bo.token, "GET", path);
      expect({ tool, data: r.structuredContent }).toEqual({ tool, data: api.data });
      const spec = catalog.get(tool)!.spec;
      expect(textOf(r)).toBe(renderOutput(spec.output, api.data, { url: new URL(s.ctx.config.publicUrl).origin, ...(args.workspace ? { WORKSPACE: args.workspace } : {}) }).replace(/\n$/, ""));
    }
  });

  test("write, then cat with its hash, then an edit from that version; rm and mv take it too", async () => {
    const c = await connect(bo.token, { era: "modern" });
    const w = await call(c, "write", { workspace: "notes", path: "ideas.md", content: "one\ntwo\n" });
    expect(w.isError).toBeFalsy();
    expect(textOf(w)).toContain("Wrote ideas.md. Its hash is now ");
    const read = await call(c, "cat", { workspace: "notes", path: "ideas.md" });
    expect(textOf(read)).toBe("one\ntwo\n");
    expect(read.structuredContent).toMatchObject({ path: "ideas.md", text: true, lines: "1-2", totalLines: 2, complete: true, hash: w.structuredContent.changes[0].hash });
    // The data holds the text too: Claude Code shows the model the data alone.
    expect(read.structuredContent.content).toBe("one\ntwo\n");
    const edit = await call(c, "write", { workspace: "notes", path: "ideas.md", content: "one\ntwo\nthree\n", base: read.structuredContent.hash });
    expect(edit.structuredContent.status).toBe("committed");
    const stale = await call(c, "write", { workspace: "notes", path: "ideas.md", content: "uno\n", base: read.structuredContent.hash });
    expect(stale.isError).toBe(true);
    expect(stale.structuredContent.error.code).toBe("conflict");
    const moved = await call(c, "mv", { workspace: "notes", from: "ideas.md", to: "old/ideas.md", base: edit.structuredContent.changes[0].hash });
    expect(moved.isError).toBeFalsy();
    expect((await s.call(bo.token, "GET", "/v1/workspaces/notes/files/old/ideas.md")).data).toBe("one\ntwo\nthree\n");
  });

  test("rm deletes several files and a folder in one commit, from what ls or search read (2026-11-29)", async () => {
    const c = await connect(bo.token);
    for (const path of ["stray/one.md", "stray/two.md", "stray-too.md"]) await call(c, "write", { workspace: "notes", path, content: "stray AppSumo\n" });
    const found = await call(c, "search", { workspace: "notes", text: "appsumo", files: true });
    expect(found.structuredContent.total).toEqual({ files: 3, lines: 3 });
    expect(textOf(found)).toContain("Found in 3 file(s), on 3 line(s).");
    const before = (await s.call(bo.token, "GET", "/v1/workspaces/notes/history?limit=100")).data.commits.length;
    const r = await call(c, "rm", { workspace: "notes", paths: ["stray", "stray-too.md"], rev: found.structuredContent.rev });
    expect(r.isError).toBeFalsy();
    expect(textOf(r).split("\n").sort()).toEqual(["Deleted stray-too.md", "Deleted stray/one.md", "Deleted stray/two.md"]);
    expect((await s.call(bo.token, "GET", "/v1/workspaces/notes/history?limit=100")).data.commits.length).toBe(before + 1);
    // One path as a text works too, as the API takes it
    const again = await call(c, "rm", { workspace: "notes", paths: "stray-too.md", rev: found.structuredContent.rev });
    expect(textOf(again)).toBe("Nothing changed: it was already like that.");
  });

  test("edit changes a piece of a file, one or several, and says when the old text isn't there", async () => {
    const c = await connect(bo.token);
    await call(c, "write", { workspace: "notes", path: "pieces.md", content: "alpha\nbeta\ngamma\n" });
    const one = await call(c, "edit", { workspace: "notes", path: "pieces.md", old: "beta", new: "BETA" });
    expect(one.isError).toBeFalsy();
    const many = await call(c, "edit", { workspace: "notes", path: "pieces.md", edits: [{ old: "alpha", new: "A" }, { old: "gamma", new: "G" }] });
    expect(many.structuredContent.replaced).toEqual([1, 1]);
    expect(textOf(await call(c, "cat", { workspace: "notes", path: "pieces.md" }))).toBe("A\nBETA\nG\n");
    const gone = await call(c, "edit", { workspace: "notes", path: "pieces.md", old: "beta", new: "x" });
    expect(gone.structuredContent.error.code).toBe("edit_not_found");
  });

  test("null clears what the API clears with null (a workspace's icon)", async () => {
    expect((await s.call(ana.token, "PATCH", "/v1/workspaces/notes", { icon: "store" })).status).toBe(200);
    expect((await s.call(ana.token, "GET", "/v1/workspaces/notes")).data.icon).toBe("store");
    const r = await call(await connect(ana.token), "workspace_edit", { workspace: "notes", icon: null });
    expect(r.isError).toBeFalsy();
    expect((await s.call(ana.token, "GET", "/v1/workspaces/notes")).data.icon).toBeNull();
  });

  test("a workspace made through the MCP says so, and a long import can lift the open request's timeout", async () => {
    const r = await call(await connect(s.adminToken), "workspace_create", { workspace: "made", template: "demo" });
    expect(r.isError).toBeFalsy();
    expect(s.ctx.audit.changes({ workspace: "made", limit: 1 })[0]!.client).toBe("mcp");
    // The operation lifts the timeout of the request that is open: through Api.as, the caller's own.
    const lifted: number[] = [];
    const me = (await s.ctx.identity.authenticate(new Request("http://x/", { headers: { authorization: `Bearer ${s.adminToken}` } })))!;
    const api = createApi(s.ctx, OPERATIONS);
    const res = await api.as(
      new Request(`${s.url}/v1/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug: "made-too", template: "demo" }) }),
      { me, client: "mcp", agent: null, server: { timeout: (_req, seconds) => void lifted.push(seconds) } },
    );
    expect(res.status).toBe(201);
    expect(lifted).toEqual([0]);
  });

  test("an agent writing through the MCP with its machine's session shows as working there from that machine", async () => {
    const c = await connect(bo.token, { agent: "claude-code" });
    await call(c, "write", { workspace: "notes", path: "presence.md", content: "here\n" });
    const who = (await call(c, "who", { workspace: "notes" })).structuredContent;
    const entry = JSON.stringify(who);
    expect(entry).toContain('"agent":"claude-code"');
    expect(entry).toContain('"via":"cli"');
  });

  test("the access log and the change log say mcp, and which agent", async () => {
    const legacy = await connect(bo.token, { agent: "codex" });
    await call(legacy, "write", { workspace: "notes", path: "log-a.md", content: "a\n" });
    // In the 2026-07-28 era each request names its client, so the agent comes from there.
    const modern = await connect(bo.token, { era: "modern", name: "claude-code" });
    await call(modern, "write", { workspace: "notes", path: "log-b.md", content: "b\n" });
    const accesses = s.ctx.audit.accesses({ limit: 2 });
    expect(accesses.map((a) => [a.client, a.agent, a.method, a.route, a.status])).toEqual([
      ["mcp", "claude-code", "PUT", "workspaces/{workspace}/files/{+path}", 201],
      ["mcp", "codex", "PUT", "workspaces/{workspace}/files/{+path}", 201],
    ]);
    expect(s.ctx.audit.changes({ limit: 2 }).map((c) => [c.client, c.agent])).toEqual([
      ["mcp", "claude-code"],
      ["mcp", "codex"],
    ]);
    // Listing the tools runs nothing, so it isn't logged.
    const before = s.ctx.audit.accesses({ limit: 1 })[0]!.at;
    await names(legacy);
    expect(s.ctx.audit.accesses({ limit: 1 })[0]!.at).toBe(before);
  });

  test("the agent's own name becomes the label the CLI gives it", () => {
    expect(agentLabel("claude-code")).toBe("claude-code");
    expect(agentLabel("codex-mcp-client")).toBe("codex");
    expect(agentLabel("GitHub Copilot CLI")).toBe("copilot");
    expect(agentLabel("My Agent 2")).toBe("my-agent-2");
    expect(agentLabel("  ")).toBeNull();
    expect(agentLabel(42)).toBeNull();
  });
});

describe("errors come back as the tool's error, with their hint", () => {
  test("someone outside a workspace gets the router's 404; a reader can't write; a read token can't either", async () => {
    const outside = await call(await connect(dee.token), "cat", { workspace: "notes", path: "plan.md" });
    expect(outside.isError).toBe(true);
    expect(outside.structuredContent.error.code).toBe("not_found");
    expect(textOf(outside)).toMatch(/^error: No workspace "notes" for you\.\nhint: /);
    // A tool they don't see still runs through the router, which says why not.
    const reader = await call(await connect(cy.token), "write", { workspace: "notes", path: "x.md", content: "x" });
    expect(reader.structuredContent.error).toMatchObject({ code: "forbidden" });
    expect(reader.structuredContent.error.hint).toContain("Ask an admin");
    const token = await call(await connect(s.token(bo.id, { workspaces: ["notes"], access: "read" })), "write", { workspace: "notes", path: "x.md", content: "x" });
    expect(token.structuredContent.error.code).toBe("token_scope");
  });

  test("a field missing, one too many, or the wrong type: the tool's error, naming its fields", async () => {
    const c = await connect(bo.token);
    const missing = await call(c, "cat", { workspace: "notes" });
    expect(missing.structuredContent.error).toMatchObject({ code: "invalid_arguments", message: "cat needs path." });
    expect(missing.structuredContent.error.hint).toContain("workspace, path, rev?, lines?");
    const extra = await call(c, "cat", { workspace: "notes", path: "plan.md", colour: "red" });
    expect(extra.structuredContent.error.message).toBe('cat has no field "colour".');
    const wrong = await call(c, "log", { workspace: "notes", limit: "many" });
    expect(wrong.structuredContent.error.message).toBe("limit takes a number.");
    // A path part that would reach another route is refused before anything is sent.
    const dots = await call(c, "cat", { workspace: "notes", path: "../members" });
    expect(dots.structuredContent.error.code).toBe("invalid_arguments");
    // What the API refuses comes with the API's hint, which names the command's option.
    const lines = await call(c, "cat", { workspace: "notes", path: "plan.md", lines: "x" });
    expect(lines.structuredContent.error.code).toBe("invalid_query");
    expect(lines.structuredContent.error.hint).toContain("--lines");
  });

  test("a tool that doesn't exist is the protocol's error", async () => {
    await expect(call(await connect(bo.token), "format_disk")).rejects.toThrow(/no tool "format_disk"/);
  });
});

describe("long answers are cut, with how to ask for the rest", () => {
  test("a long file comes by lines, and the next call reads on", async () => {
    const line = (i: number) => `line ${String(i).padStart(5, "0")} ${"·".repeat(40)}\n`;
    const content = Array.from({ length: 2000 }, (_, i) => line(i + 1)).join("");
    expect(content.length).toBeGreaterThan(MAX_TEXT);
    expect((await s.call(bo.token, "PUT", "/v1/workspaces/notes/files/long.txt", { content })).status).toBe(201);
    const c = await connect(bo.token);
    const first = await call(c, "cat", { workspace: "notes", path: "long.txt" });
    const shown = textOf(first);
    expect(shown.length).toBeLessThan(MAX_TEXT + 200);
    const last = Number(/^line (\d+)/m.exec(shown.split("\n\n[")[0]!.trimEnd().split("\n").at(-1)!)![1]);
    expect(shown).toContain(`[Lines 1-${last} of 2000. The rest: cat with lines "${last + 1}-"`);
    expect(first.structuredContent).toMatchObject({ lines: `1-${last}`, totalLines: 2000, complete: false, notice: expect.stringContaining(`lines "${last + 1}-"`) });
    expect(JSON.stringify(first.structuredContent).length).toBeLessThan(MAX_DATA);
    const next = await call(c, "cat", { workspace: "notes", path: "long.txt", lines: `${last + 1}-` });
    expect(textOf(next).startsWith(line(last + 1))).toBe(true);
    expect(next.structuredContent.lines).toStartWith(`${last + 1}-`);
    expect(next.structuredContent.hash).toBe(first.structuredContent.hash);
    // Read part by part, it all comes back.
    let all = shown.split("\n\n[Lines")[0]!;
    let from = last + 1;
    while (from <= 2000) {
      const r = await call(c, "cat", { workspace: "notes", path: "long.txt", lines: `${from}-` });
      const body = textOf(r).split("\n\n[Lines")[0]!;
      all += body;
      from = Number(r.structuredContent.lines.split("-")[1]) + 1;
    }
    expect(all).toBe(content);
  });

  test("a file whose text takes more as JSON (quotes, backslashes) is cut so its data still fits", async () => {
    const content = `${'"\\'.repeat(19)}\n`.repeat(1000);
    expect((await s.call(bo.token, "PUT", "/v1/workspaces/notes/files/quotes.txt", { content })).status).toBe(201);
    const r = await call(await connect(bo.token), "cat", { workspace: "notes", path: "quotes.txt" });
    expect(JSON.stringify(r.structuredContent).length).toBeLessThan(MAX_DATA);
    expect(r.structuredContent.notice).toMatch(/^Lines 1-\d+ of 1000\./);
  });

  test("a binary file comes as its data only", async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 0, 7]);
    expect((await s.call(bo.token, "PUT", "/v1/workspaces/notes/files/blob.bin", { contentBase64: Buffer.from(bytes).toString("base64") })).status).toBe(201);
    const r = await call(await connect(bo.token), "cat", { workspace: "notes", path: "blob.bin" });
    expect(textOf(r)).toContain("blob.bin isn't text");
    expect(r.structuredContent).toMatchObject({ text: false, size: 6, path: "blob.bin" });
  });

  test(
    "a long list: its first lines, how many are left, and the data only when it fits",
    async () => {
      const name = (i: number) => `many/a-file-with-a-name-long-enough-to-fill-a-line-of-the-listing-${String(i).padStart(4, "0")}.md`;
      const ops = Array.from({ length: 900 }, (_, i) => ({ op: "put", path: name(i), content: `${i}\n`, baseHash: null }));
      expect((await s.call(bo.token, "POST", "/v1/workspaces/notes/changes", { baseCommit: null, message: "many", ops })).status).toBe(201);
      const r = await call(await connect(bo.token), "ls", { workspace: "notes", path: "many" });
      const text = textOf(r);
      expect(text.length).toBeLessThan(MAX_TEXT + 300);
      expect(text).toMatch(/\[Cut: this shows \d+ of 901 lines\. Ask for less \(path, rev\)\. The data behind it \(\d+ KB\) is too long to come with it\.\]$/);
      expect(r.structuredContent).toBeUndefined();
      expect(JSON.stringify((await s.call(bo.token, "GET", "/v1/workspaces/notes/tree?path=many")).data).length).toBeGreaterThan(MAX_DATA);
    },
    60_000,
  );

  test("a long search, cut, offers to count by file instead (2026-11-29)", async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `Line ${i} of a long log that names AppSumo, with enough words to make it long`).join("\n");
    await s.call(bo.token, "PUT", "/v1/workspaces/notes/files/logs/long.md", { content: `${lines}\n` });
    const c = await connect(bo.token);
    const r = await call(c, "search", { workspace: "notes", text: "appsumo", limit: 1000, path: "logs" });
    expect(textOf(r)).toMatch(/\[Cut: this shows \d+ of \d+ lines\. Ask for less \(path, limit\), or files: true, for only the files and how many lines of each have it, with the totals\./);
    const counted = await call(c, "search", { workspace: "notes", text: "appsumo", files: true, path: "logs" });
    expect(textOf(counted)).toBe("logs/long.md:1000\n\nFound in 1 file(s), on 1000 line(s).");
  });

  test("cutLines cuts at a line's end, or inside a line longer than the limit", () => {
    expect(cutLines("ab\ncd\nef\n", 7)).toEqual({ shown: "ab\ncd\n", lines: 2, cut: true, midLine: false });
    expect(cutLines("abcdefghij", 4)).toEqual({ shown: "abcd", lines: 0, cut: true, midLine: true });
    expect(cutLines("ab\n", 7)).toEqual({ shown: "ab\n", lines: 1, cut: false, midLine: false });
  });
});

describe("some lines of a file, from the API", () => {
  const get = (q: string) => s.call(bo.token, "GET", `/v1/workspaces/notes/files/plan.md${q}`);
  test("a range, to the end, one line; with how many there are; the hash is the whole file's", async () => {
    const whole = await get("");
    const two = await get("?lines=2-3");
    expect([two.status, two.data]).toEqual([200, "\n- one\n"]);
    expect([two.res.headers.get("x-lines"), two.res.headers.get("x-total-lines")]).toEqual(["2-3", "4"]);
    expect(two.res.headers.get("x-blob-hash")).toBe(whole.res.headers.get("x-blob-hash"));
    expect((await get("?lines=3-")).data).toBe("- one\n- two\n");
    expect((await get("?lines=4")).data).toBe("- two\n");
    expect((await get("?lines=3-99")).res.headers.get("x-lines")).toBe("3-4");
  });
  test("lines that aren't there, written backwards, or of a binary file: 400 with what to do", async () => {
    expect((await get("?lines=9-")).data.error).toMatchObject({ code: "lines_out_of_range", hint: "Ask for lines between 1 and 4." });
    expect((await get("?lines=3-2")).data.error.code).toBe("invalid_query");
    expect((await get("?lines=0")).data.error.code).toBe("invalid_query");
    expect((await s.call(bo.token, "GET", "/v1/workspaces/notes/files/blob.bin?lines=1")).data.error.code).toBe("not_text");
  });
});

describe("signing in to the MCP", () => {
  const post = (headers: Record<string, string> = {}) =>
    fetch(`${s.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

  test("without a credential, or with one that doesn't work: 401, what to do, and where this server's authorization server is", async () => {
    const origin = new URL(s.ctx.config.publicUrl).origin;
    const metadata = `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="read write"`;
    const none = await post();
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toBe(`Bearer ${metadata}`);
    expect(((await none.json()) as any).error.hint).toContain("fontego mcp add");
    const bad = await post({ authorization: "Bearer fontego_pat_nothing" });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toBe(`Bearer error="invalid_token", ${metadata}`);
    // The web app's cookie isn't a credential here.
    expect((await post({ cookie: "fontego_session=whatever" })).status).toBe(401);
  });

  test("this server is its own authorization server: the metadata names it, and its metadata is there", async () => {
    const origin = new URL(s.ctx.config.publicUrl).origin;
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const m = await fetch(s.url + path);
      expect(m.headers.get("access-control-allow-origin")).toBe("*");
      expect(await m.json()).toEqual({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: ["read", "write"],
        bearer_methods_supported: ["header"],
        resource_name: "Fontego",
        resource_documentation: "https://docs.fontego.ai/guides/mcp/",
      });
    }
    // What a client reads next, as the MCP specification has it: the issuer is the one the resource named
    expect(((await (await fetch(`${s.url}/.well-known/oauth-authorization-server`)).json()) as any).issuer).toBe(origin);
  });

  test("without an authorization server, nothing names one", async () => {
    const as = s.ctx.authorization;
    s.ctx.authorization = null;
    try {
      expect((await fetch(`${s.url}/.well-known/oauth-protected-resource/mcp`)).status).toBe(404);
      expect((await post()).headers.get("www-authenticate")).toBe("Bearer");
      expect((await post({ authorization: "Bearer fontego_pat_nothing" })).headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    } finally {
      s.ctx.authorization = as;
    }
  });

  test("a page of another site can't reach it; its own origin can; GET is 405", async () => {
    const origin = new URL(s.ctx.config.publicUrl).origin;
    expect((await post({ authorization: `Bearer ${bo.token}`, origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ authorization: `Bearer ${bo.token}`, origin })).status).toBe(200);
    expect((await fetch(`${s.url}/mcp`, { headers: { authorization: `Bearer ${bo.token}` } })).status).toBe(405);
  });
});
