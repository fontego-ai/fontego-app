// Anything the web app can do, the CLI can do too. Every operation says which CLI command uses it (or why none does), and
// every declared command must fit its route: its arguments and flags land on real parameters and fields, and its
// output templates are valid. The CLI's own tests check the other half: that it can run what the server declares.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  checkChoices,
  checkTemplate,
  choicesArgs,
  COMMANDS_HEADER,
  outputTemplates,
  pathParams,
  renderTemplate,
  splitTarget,
  templateVars,
  type CommandDecl,
  type CommandsManifest,
} from "@fontego/core";
import { apiPath } from "../src/http/manifest.ts";
import type { Operation } from "../src/http/operation.ts";
import { OPERATIONS } from "../src/operations.ts";
import { startTestServer, type TestServer } from "./helpers.ts";

const shapeKeys = (schema: unknown): string[] => Object.keys((schema as { shape?: Record<string, unknown> } | undefined)?.shape ?? {});

/** The GET operation that answers a choices path: `/workspaces/{WORKSPACE}/members` → GET /workspaces/{workspace}/members. */
const choicesRoute = (from: string) =>
  OPERATIONS.find((o) => o.method === "GET" && o.path.replace(/\{\+?[A-Za-z0-9_]+\}/g, "{}") === from.replace(/\{[A-Z0-9_]+\}/g, "{}"));

function problems(r: Operation, c: CommandDecl): string[] {
  const out: string[] = [];
  const where = `${r.method} ${apiPath(r)} → fontego ${c.name}`;
  const params = pathParams(r.path);
  const targets = [...(c.args ?? []).map((a) => a.to), ...(c.flags ?? []).map((f) => f.to)];
  for (const t of targets) {
    const { where: w, key } = splitTarget(t);
    const known = w === "path" ? params : w === "query" ? shapeKeys(r.query) : shapeKeys(r.body);
    if (!known.includes(key)) out.push(`${where}: ${t} is not a ${w} parameter of the route`);
  }
  for (const p of params) {
    if (!(c.args ?? []).some((a) => a.to === `path.${p}` && !a.optional)) out.push(`${where}: no required argument fills {${p}}`);
  }
  const args = c.args ?? [];
  if (args.some((a, i) => !a.optional && args.slice(0, i).some((b) => b.optional))) out.push(`${where}: a required argument after an optional one`);
  if (args.some((a) => a.secret && !a.optional)) out.push(`${where}: a secret argument must be optional, so the CLI can ask for it`);
  if (r.access === "serverAdmin" && !c.admin) out.push(`${where}: only server admins can call it, so the command needs admin: true`);
  // Where a person picks an argument from: a GET route of this server that the command's users may call.
  args.forEach((a, i) => {
    if (!a.choices) return;
    for (const p of checkChoices(a.choices, args.slice(0, i))) out.push(`${where}: ${a.name}: ${p}`);
    if (!("from" in a.choices)) return;
    const route = choicesRoute(a.choices.from);
    if (!route) out.push(`${where}: ${a.name} is picked from ${a.choices.from}, which no GET route answers`);
    else if (route.access === "serverAdmin" && r.access !== "serverAdmin") out.push(`${where}: ${a.name} is picked from ${a.choices.from}, which only server admins can read`);
  });
  const templates = outputTemplates(c.output);
  if ((c.output.kind === "table" || c.output.kind === "lines") && c.output.details) {
    const { rows, total } = c.output.details;
    for (const f of [rows, ...(total !== undefined ? [total] : [])]) if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(f)) out.push(`${where}: details "${f}" doesn't name a field`);
  }
  // A secret never goes into what is printed.
  const vars = new Set(["url", ...args.filter((a) => !a.secret).map((a) => a.name), ...(c.flags ?? []).map((f) => f.name)]);
  for (const t of templates) {
    for (const p of checkTemplate(t)) out.push(`${where}: ${p}`);
    for (const v of templateVars(t)) if (!vars.has(v)) out.push(`${where}: {$${v}} is neither an argument, a flag nor $url`);
  }
  if (!c.summary || !c.group) out.push(`${where}: needs a summary and a group`);
  if (!/^[a-z][a-z-]*( [a-z][a-z-]*)*$/.test(c.name)) out.push(`${where}: command names are lowercase words`);
  return out;
}

describe("every operation is reachable from the CLI", () => {
  test("each operation declares a command, the built-in commands that use it, or why it has none", () => {
    for (const r of OPERATIONS) {
      const where = `${r.method} ${apiPath(r)}`;
      if ("exempt" in r.cli) expect(r.cli.exempt.length, where).toBeGreaterThan(10);
      if ("builtins" in r.cli) expect(r.cli.builtins.length, where).toBeGreaterThan(0);
      if (typeof r.access === "object") expect(pathParams(r.path), where).toContain("workspace");
    }
  });

  test("declared commands fit their operations", () => {
    const found = OPERATIONS.flatMap((r) => ("command" in r.cli ? problems(r, r.cli.command) : []));
    expect(found).toEqual([]);
  });

  test("command names and aliases are unique", () => {
    const names = OPERATIONS.flatMap((r) => ("command" in r.cli ? [r.cli.command.name, ...(r.cli.command.aliases ?? [])] : []));
    expect(names.length).toBeGreaterThan(5);
    expect(new Set(names).size).toBe(names.length);
  });

  test("method and path are unique", () => {
    const keys = OPERATIONS.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("the API describes itself", () => {
  let s: TestServer;
  beforeAll(() => {
    s = startTestServer();
  });
  afterAll(() => s.stop());

  test("GET /v1/commands needs no token, and every answer carries its version", async () => {
    const res = await fetch(`${s.url}/v1/commands`);
    expect(res.status).toBe(200);
    const m = (await res.json()) as CommandsManifest;
    expect(m.version).toMatch(/^[0-9a-f]{16}$/);
    expect(res.headers.get(COMMANDS_HEADER)).toBe(m.version);
    expect(m.builtins).toEqual(expect.arrayContaining(["sync", "watch", "open", "help"]));
    const members = m.commands.find((c) => c.name === "members set")!;
    expect(members.request).toEqual({ method: "PUT", path: "/v1/workspaces/{workspace}/members/{person}" });
    // Errors carry it too, so a CLI notices a newer server whatever it asked.
    expect((await s.call("fontego_nope", "GET", "/v1/me")).res.headers.get(COMMANDS_HEADER)).toBe(m.version);
  });

  test("the index lists every endpoint with its access, its command and what it takes", async () => {
    const index = (await fetch(`${s.url}/v1`).then((r) => r.json())) as { endpoints: any[]; name: string };
    expect(index.name).toBe("Fontego");
    expect(index.endpoints.length).toBe(OPERATIONS.length);
    const create = index.endpoints.find((e) => e.method === "POST" && e.path === "/v1/workspaces");
    expect(create).toMatchObject({ access: "server admins", cli: "fontego workspace create" });
    expect(create.body.properties.slug.type).toBe("string");
    const changes = index.endpoints.find((e) => e.path === "/v1/workspaces/{workspace}/changes");
    expect(changes.cli).toEqual(["fontego clone", "fontego link", "fontego sync", "fontego watch"]);
  });

  test("every list a command's argument is picked from comes back, and each row gives a value", async () => {
    // With a tag, so the instance's tags (admin tags rename) have a row too
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "picks", tags: ["picked"] });
    // One of each thing to pick: a token and a connected app of the admin's (their session is the call's own)
    const admin = s.ctx.users.byEmail("admin@example.org")!.id;
    s.token(admin, { name: "ci" });
    s.ctx.apps.open(
      admin,
      { clientId: "https://app.example.org/client.json", name: "Some app", redirectUri: "http://127.0.0.1:9/cb", refresh: true, resource: `${s.url}/mcp` },
      { workspaceIds: null, access: "read", days: 30 },
    );
    const declared = OPERATIONS.flatMap((r) => ("command" in r.cli ? (r.cli.command.args ?? []) : []));
    const lists = declared.flatMap((a) => (a.choices && "from" in a.choices ? [a.choices] : []));
    expect(lists.length).toBeGreaterThan(3);
    // Sessions, tokens and apps too: whoever closes one picks it from its list
    for (const from of ["/me/sessions", "/me/tokens", "/me/apps", "/admin/sessions", "/admin/tokens", "/admin/apps"]) expect(lists.map((c) => c.from)).toContain(from);
    for (const c of lists) {
      // Every argument a list uses so far is a workspace; another one needs a value here.
      for (const name of choicesArgs(c.from)) expect(name).toBe("WORKSPACE");
      const path = `/v1${c.from.replace("{WORKSPACE}", "picks")}`;
      const r = await s.call(s.adminToken, "GET", path);
      expect(r.status, path).toBe(200);
      const rows = c.rows ? r.data[c.rows] : r.data;
      expect(Array.isArray(rows) && rows.length > 0, `${path}: ${c.rows ?? "the answer"} is a list with rows`).toBe(true);
      for (const row of rows) {
        expect(renderTemplate(c.value, row), `${path}: ${c.value}`).not.toBe("");
        if (c.label) expect(renderTemplate(c.label, row), `${path}: ${c.label}`).not.toMatch(/^\s*$|undefined|\{/);
      }
    }
  });

  test("a known path with the wrong method says which methods work", async () => {
    const r = await s.call(s.adminToken, "POST", "/v1/me");
    expect(r.status).toBe(405);
    expect(r.data.error.hint).toContain("GET");
  });

  test("bad input comes back as 400 with the field at fault", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "w" });
    const r = await s.call(s.adminToken, "PUT", "/v1/workspaces/w/members/admin@example.org", { role: "owner" });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatchObject({ code: "invalid_body" });
    expect(r.data.error.message).toContain("role");
    // An argument of the command: in its words, with the values it takes
    expect(r.data.error.hint).toBe("ROLE takes reader, editor or admin (fontego help members set).");
    // A field no argument fills: the values, and where to read the rest
    const deep = await s.call(s.adminToken, "POST", "/v1/workspaces/w/changes", { baseCommit: null, ops: [{ op: "rename", path: "a.md" }] });
    expect(deep.status).toBe(400);
    expect(deep.data.error.hint).toContain("GET /v1 shows what each endpoint takes.");
  });
});
