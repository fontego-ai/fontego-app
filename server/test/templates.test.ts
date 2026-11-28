// What a template brings besides its files (.fontego/template.toml): an icon, tags and the line of its top-level
// folders. The file itself never comes in, a wrong one stops the creation before anything is written, and what is
// given when creating wins.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDoctor } from "../src/install/doctor.ts";
import { startTestServer, tempDir, type TestServer } from "./helpers.ts";

const MAIN = join(import.meta.dir, "../src/main.ts");
let s: TestServer;
let templates: string;
const dirs: string[] = [];

/** A template in the instance's folder: its files, and its manifest when given */
function template(name: string, files: Record<string, string>, manifest?: string) {
  const dir = join(templates, name);
  rmSync(dir, { recursive: true, force: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  if (manifest !== undefined) {
    mkdirSync(join(dir, ".fontego"), { recursive: true });
    writeFileSync(join(dir, ".fontego/template.toml"), manifest);
  }
}

const create = (body: Record<string, unknown>) => s.call(s.adminToken, "POST", "/v1/workspaces", body);
const listed = async () => (await s.call(s.adminToken, "GET", "/v1/templates")).data.templates as Array<Record<string, unknown>>;
const folders = async (slug: string) => (await s.call(s.adminToken, "GET", `/v1/workspaces/${slug}/folders`)).data.folders;

beforeAll(() => {
  templates = tempDir("fontego-templates-");
  dirs.push(templates);
  s = startTestServer({ env: { FONTEGO_TEMPLATES_DIR: templates } });
  template(
    "client",
    {
      "README.md": "# A client: context, meetings and proposals\n",
      "context.md": "Who they are.\n",
      "meetings/README.md": "One file per meeting.\n",
      "proposals/README.md": "Drafts.\n",
      "cache/tmp.txt": "scratch\n",
      ".fontegoignore": "cache/\n",
    },
    `icon = "briefcase"
tags = ["Client", "Q4 planning", "client"]

[folders]
meetings = "One file per meeting, newest first."
"proposals/" = "Drafts until a person sends them."
cache = "Never comes in: the template's own rules ignore it."
`,
  );
});
afterAll(() => {
  s.stop();
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

describe("a template's manifest", () => {
  test("the built-in demo brings its icon, its tags and a line for each of its folders, and never the file itself", async () => {
    const r = await create({ slug: "bakery", template: "demo" });
    expect(r.status).toBe(201);
    expect([r.data.icon, r.data.tags]).toEqual(["store", ["example", "bakery"]]);
    expect(r.data.imported.skipped).toEqual([]);
    const lines = await folders("bakery");
    expect(lines.filter((f: { description: string | null }) => f.description).map((f: { path: string; description: string; updatedBy: string }) => [f.path, f.updatedBy])).toEqual([
      ["clients", "Admin"],
      ["knowledge", "Admin"],
    ]);
    const files = (await s.ctx.repos.tree("bakery", "main", "", true)).map((e) => e.path);
    expect(files.filter((p) => p.startsWith(".fontego/"))).toEqual([]);
    expect(files).toContain(".fontegoignore");
  });

  test("an instance's template, its tags written as they are kept, and lines only for the folders that came in", async () => {
    expect((await listed()).find((t) => t.name === "client")).toEqual({
      name: "client",
      description: "A client: context, meetings and proposals",
      from: "instance",
      icon: "briefcase",
      tags: ["client", "q4-planning"],
      folders: 3,
    });
    const r = await create({ slug: "acme", template: "client" });
    expect(r.status).toBe(201);
    expect([r.data.icon, r.data.tags]).toEqual(["briefcase", ["client", "q4-planning"]]);
    expect(r.data.imported.skipped.map((k: { path: string }) => k.path)).toEqual(["cache/"]);
    const lines = await folders("acme");
    expect(lines.map((f: { path: string; description: string | null; exists: boolean }) => [f.path, f.description, f.exists])).toEqual([
      ["meetings", "One file per meeting, newest first.", true],
      ["proposals", "Drafts until a person sends them.", true],
    ]);
  });

  test("what is given when creating wins, also to say none", async () => {
    let r = await create({ slug: "given", template: "client", icon: "scales", tags: "Legal" });
    expect([r.data.icon, r.data.tags]).toEqual(["scales", ["legal"]]);
    r = await create({ slug: "bare", template: "client", icon: "none", tags: [] });
    expect([r.data.icon, r.data.tags]).toEqual([null, []]);
    r = await create({ slug: "plain", icon: "flag", tags: ["x"] });
    expect([r.data.icon, r.data.tags]).toEqual(["flag", ["x"]]);
    const bad = await create({ slug: "wrong-icon", template: "client", icon: "legal" });
    expect([bad.status, bad.data.error.code]).toEqual([422, "invalid_icon"]);
    expect(s.ctx.workspaces.find("wrong-icon")).toBeNull();
  });

  const broken: Array<[string, string, Record<string, string>, string]> = [
    ["bad-toml", "icon = ", {}, "isn't valid TOML"],
    ["bad-key", 'icon = "flag"\ncategory = "Clients"\n', {}, "keys a template doesn't take (category)"],
    ["bad-icon", 'icon = "legal"\n', {}, `icon "legal" is not one of Fontego's icons`],
    ["bad-tag", 'tags = ["ok", "a/b"]\n', {}, `tags: "a/b" can't be a tag`],
    ["bad-type", 'tags = "one, two"\n', {}, "tags"],
    ["deep-folder", '[folders]\n"a/b" = "Deep"\n', { "a/b/x.md": "x" }, `"a/b" isn't a top-level folder`],
    ["no-folder", '[folders]\nghost = "Nothing here"\n', { "x.md": "x" }, `"ghost" isn't a folder of the template`],
    ["file-folder", '[folders]\n"x.md" = "A file"\n', { "x.md": "x" }, `"x.md" isn't a folder of the template`],
    ["reserved", '[folders]\n".git" = "No"\n', { "x.md": "x" }, `".git"`],
    ["long-line", `[folders]\ndocs = "${"x".repeat(301)}"\n`, { "docs/x.md": "x" }, "at most 300 characters"],
    ["two-lines", '[folders]\ndocs = """one\ntwo"""\n', { "docs/x.md": "x" }, "one line"],
  ];

  test("a wrong one is listed with what is wrong, and creating from it stops before anything is written", async () => {
    for (const [name, manifest, files, problem] of broken) template(name, { "README.md": `# ${name}\n`, ...files }, manifest);
    const all = await listed();
    for (const [name, , , problem] of broken) {
      const t = all.find((x) => x.name === name)!;
      expect([name, t.problem]).toEqual([name, expect.stringContaining(problem)]);
      expect(t.problem).toStartWith(".fontego/template.toml");
      const r = await create({ slug: `from-${name}`, template: name });
      expect([name, r.status, r.data.error.code]).toEqual([name, 422, "invalid_template"]);
      expect(r.data.error.message).toContain(`The template "${name}" can't be used`);
      expect(s.ctx.workspaces.find(`from-${name}`)).toBeNull();
      expect(await s.ctx.repos.exists(`from-${name}`)).toBe(false);
    }
  });

  test("its icon by the API's own rule: any case, and empty or none for none", async () => {
    template("cased", { "README.md": "# Cased\n" }, 'icon = " Briefcase "\n');
    template("noicon", { "README.md": "# None\n" }, 'icon = "none"\n');
    const all = await listed();
    expect(all.find((t) => t.name === "cased")).toMatchObject({ icon: "briefcase" });
    expect(all.find((t) => t.name === "noicon")).toMatchObject({ icon: null });
    expect(all.find((t) => t.name === "noicon")!.problem).toBeUndefined();
    rmSync(join(templates, "cased"), { recursive: true });
    rmSync(join(templates, "noicon"), { recursive: true });
  });

  test("a link to nothing among them, or a folder of templates that can't be read, keeps nothing else from working", async () => {
    symlinkSync(join(templates, "nowhere"), join(templates, "dangling"));
    try {
      const names = (await listed()).map((t) => t.name);
      expect(names).toContain("demo");
      expect(names).toContain("client");
      expect(names).not.toContain("dangling");
    } finally {
      rmSync(join(templates, "dangling"));
    }
    chmodSync(templates, 0o000);
    try {
      expect((await listed()).map((t) => t.name)).toEqual(["demo"]);
      expect((await create({ slug: "still-works", template: "demo" })).status).toBe(201);
      const check = (await runDoctor({ ...s.ctx.config, publicUrl: s.url })).checks.find((c) => c.check === "templates")!;
      expect(check).toMatchObject({ status: "warn", detail: expect.stringContaining(`can't read ${templates} (EACCES)`) });
    } finally {
      chmodSync(templates, 0o755);
    }
  });

  test("doctor names each template with a problem", async () => {
    const check = (await runDoctor({ ...s.ctx.config, publicUrl: s.url })).checks.find((c) => c.check === "templates")!;
    expect(check.status).toBe("warn");
    for (const [name] of broken) expect(check.detail).toContain(`${name} (instance)`);
    expect(check.hint).toContain(".fontego/template.toml");
    for (const [name] of broken) rmSync(join(templates, name), { recursive: true, force: true });
    expect((await runDoctor({ ...s.ctx.config, publicUrl: s.url })).checks.find((c) => c.check === "templates")).toMatchObject({ status: "ok", detail: "2 template(s): demo, client" });
  });
});

describe("fontego-server", () => {
  function run(dir: string, env: Record<string, string>, ...args: string[]) {
    const r = Bun.spawnSync([process.execPath, MAIN, ...args], { env: { ...process.env, FONTEGO_DATA_DIR: dir, FONTEGO_PUBLIC_URL: "https://fontego.example.org", ...env } });
    const out = r.stdout.toString();
    return { code: r.exitCode, out, json: () => JSON.parse(out) };
  }
  const fresh = () => {
    const d = tempDir("fontego-templates-server-");
    dirs.push(d);
    return d;
  };

  test("init checks the template before writing anything: a wrong one makes no admin and loses no token", () => {
    const dir = fresh();
    template("init-bad", { "README.md": "# Bad\n" }, 'icon = "legal"\n');
    const bad = run(dir, { FONTEGO_TEMPLATES_DIR: templates }, "init", "ana@example.org", "--workspace", "notes", "--template", "init-bad", "--token", "--json");
    expect(bad.code).toBe(1);
    expect(bad.json().error.code).toBe("invalid_template");
    const missing = run(dir, {}, "init", "ana@example.org", "--workspace", "notes", "--template", "nope", "--token", "--json");
    expect(missing.json().error.code).toBe("no_template");
    const r = run(dir, {}, "init", "ana@example.org", "--workspace", "notes", "--template", "demo", "--token", "--json").json();
    expect(r.admin.created).toBe(true);
    expect(r.token).toStartWith("fontego_");
  });

  test("init takes the first workspace's icon and tags, from options or from [init.workspace], and checks them first", () => {
    const dir = fresh();
    const bad = run(dir, {}, "init", "ana@example.org", "--workspace", "notes", "--template", "demo", "--workspace-icon", "legal", "--json");
    expect(bad.code).toBe(1);
    expect(bad.json().error).toMatchObject({ code: "invalid_icon", hint: expect.stringContaining("scales") });
    const badTags = run(dir, {}, "init", "ana@example.org", "--workspace", "notes", "--workspace-tags", "ok, a/b", "--json");
    expect(badTags.json().error.code).toBe("invalid_tags");
    // Nothing was written: the admin can still be someone else
    const r = run(dir, {}, "init", "bea@example.org", "--workspace", "notes", "--template", "demo", "--workspace-icon", "Rocket", "--workspace-tags", "Launch, Q4", "--json");
    expect(r.code).toBe(0);
    expect(r.json().workspace).toMatchObject({ slug: "notes", icon: "rocket", tags: ["launch", "q4"], created: true });

    const cfgDir = fresh();
    const cfg = join(cfgDir, "fontego.toml");
    writeFileSync(cfg, '[init]\nadmin = "ana@example.org"\n\n[init.workspace]\nslug = "start"\ntemplate = "demo"\nicon = "none"\ntags = ["Shop", "demo"]\n');
    const fromFile = run(fresh(), { FONTEGO_CONFIG: cfg }, "init", "--json").json();
    expect(fromFile.workspace).toMatchObject({ slug: "start", icon: null, tags: ["shop", "demo"] });
  });

  test("workspace create takes --icon and --tags; templates says what each brings", () => {
    const dir = fresh();
    run(dir, {}, "init", "ana@example.org", "--json");
    const r = run(dir, {}, "workspace", "create", "shop", "--template", "demo", "--icon", "cart", "--tags", "Shop, demo", "--json");
    expect(r.code).toBe(0);
    const ws = run(dir, {}, "workspace", "list", "--json").json();
    expect(ws.map((w: { slug: string; icon: string; tags: string }) => [w.slug, w.icon, JSON.parse(w.tags)])).toEqual([["shop", "cart", ["shop", "demo"]]]);
    const text = run(dir, {}, "templates").out;
    expect(text).toContain("demo  (built-in)  Crumb & Co. (demo workspace)  icon store  tags example, bakery  2 folder lines");
  });
});
