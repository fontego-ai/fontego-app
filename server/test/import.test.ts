// Filling a new workspace: empty, from a template, a folder, a zip or a Git repository, with every rule a write has
// (rejected paths, secrets, size, symlinks) and the ignore rules the source carries.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../src/git.ts";
import { createWorkspace, sourceFrom } from "../src/workspaces/import.ts";
import { makeGitRepo, makeZip, startTestServer, tempDir, type TestServer } from "./helpers.ts";

let s: TestServer;
let src: string;
const who = () => {
  const u = s.ctx.users.byEmail("admin@example.org")!;
  return { user: { id: u.id, name: u.name, email: u.email }, by: null, client: "test", agent: null };
};
const tree = async (slug: string) => (await s.ctx.repos.tree(slug, "main", "", true)).map((e) => `${e.mode} ${e.path}`).sort();
const skippedCodes = (r: { skipped: Array<{ path: string; code: string }> }) => Object.fromEntries(r.skipped.map((k) => [k.path, k.code]));

beforeAll(() => {
  s = startTestServer({ env: { FONTEGO_MAX_FILE_BYTES: "8000" } });
  src = tempDir("fontego-import-src-");
});
afterAll(() => {
  s.stop();
  rmSync(src, { recursive: true, force: true });
});

describe("importing into a new workspace", () => {
  test("from a template: its files, the protected ones too, since whoever imports is the workspace's admin", async () => {
    const { imported, row } = await createWorkspace(s.ctx, "from-demo", {}, sourceFrom({ template: "demo" }), who());
    expect(imported.kind).toBe("template");
    expect(imported.skipped).toEqual([]);
    const files = await tree("from-demo");
    expect(files).toContain("100644 AGENTS.md");
    expect(files).toContain("120000 .claude/skills");
    expect(files).toContain("100644 .fontegoignore");
    expect(s.ctx.workspaces.roleOf(row.id, who().user.id)).toBe("admin");
    const log = await s.ctx.repos.log("from-demo", { rev: "main", limit: 5 });
    expect(log).toHaveLength(1);
    expect(log[0]!.trailers.Client).toBe("test");
    await expect(createWorkspace(s.ctx, "nope", {}, sourceFrom({ template: "missing" }), who())).rejects.toThrow('There is no template "missing"');
    expect(s.ctx.workspaces.find("nope")).toBeNull();
  });

  test("from a folder: what the rules refuse or ignore stays out, and is listed", async () => {
    const dir = join(src, "folder");
    mkdirSync(join(dir, "docs"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, "docs", "a.md"), "A\n");
    writeFileSync(join(dir, "docs", ".fontegoignore"), "*.tmp\n");
    writeFileSync(join(dir, "docs", "scratch.tmp"), "x");
    writeFileSync(join(dir, ".fontegoignore"), "node_modules/\n");
    writeFileSync(join(dir, "node_modules", "pkg", "i.js"), "x");
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(dir, ".claude", "settings.json"), "{}");
    writeFileSync(join(dir, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(dir, ".env"), "TOKEN=1\n");
    writeFileSync(join(dir, "big.bin"), new Uint8Array(9000));
    writeFileSync(join(dir, "run.sh"), "echo hi\n");
    chmodSync(join(dir, "run.sh"), 0o755);
    writeFileSync(join(dir, ".DS_Store"), "x");
    symlinkSync("docs/a.md", join(dir, "link"));
    symlinkSync("../../outside", join(dir, "escape"));
    const { imported } = await createWorkspace(s.ctx, "from-folder", {}, sourceFrom({ from: dir }), who());
    expect(await tree("from-folder")).toEqual(["100644 .fontegoignore", "100644 AGENTS.md", "100644 docs/.fontegoignore", "100644 docs/a.md", "100755 run.sh", "120000 link"].sort());
    expect(skippedCodes(imported)).toEqual({
      ".DS_Store": "ignored",
      ".claude/settings.json": "path_rejected",
      ".env": "secret_file",
      ".git/": "ignored",
      "big.bin": "file_too_large",
      "docs/scratch.tmp": "ignored",
      escape: "path_escapes",
      "node_modules/": "ignored",
    });
    expect(imported.files).toBe(6);
    expect(imported.summary).toBe("6 files from the folder folder; 8 left out.");
  });

  test("from a folder whose ignore files are a link to /dev/zero or a pipe: it comes in, and those rules don't count", async () => {
    const dir = join(src, "odd-rules");
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "a.log"), "a\n");
    writeFileSync(join(dir, "docs", "b.log"), "b\n");
    symlinkSync("/dev/zero", join(dir, ".fontegoignore"));
    expect(Bun.spawnSync(["mkfifo", join(dir, "docs", ".fontegoignore")]).exitCode).toBe(0); // nobody ever writes to it
    const { imported } = await createWorkspace(s.ctx, "odd-rules", {}, sourceFrom({ from: dir }), who());
    expect(await tree("odd-rules")).toEqual(["100644 a.log", "100644 docs/b.log"]);
    // Neither comes in as a file either: one is a link that points outside, the other no file.
    expect(skippedCodes(imported)).toEqual({ ".fontegoignore": "invalid_symlink", "docs/.fontegoignore": "not_a_file" });
  });

  test("from a zip: the folder it wraps comes in at the top, with modes and symlinks; macOS junk stays out", async () => {
    const zip = join(src, "notes.zip");
    writeFileSync(
      zip,
      makeZip([
        { path: "notes/README.md", content: "# Notes\n" },
        { path: "notes/bin/run", content: "echo\n", mode: 0o100755, stored: true },
        { path: "notes/latest", content: "README.md", mode: 0o120000 },
        { path: "notes/keys.txt", content: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n" },
        { path: "notes/bomb.txt", content: "x".repeat(20000) },
        { path: "__MACOSX/notes/._README.md", content: "junk" },
      ]),
    );
    const { imported } = await createWorkspace(s.ctx, "from-zip", {}, sourceFrom({ from: zip }), who());
    expect(await tree("from-zip")).toEqual(["100644 README.md", "100755 bin/run", "120000 latest"]);
    expect(skippedCodes(imported)).toEqual({ "keys.txt": "secret_content", "bomb.txt": "file_too_large" });
    writeFileSync(join(src, "broken.zip"), "not a zip");
    await expect(createWorkspace(s.ctx, "broken", {}, sourceFrom({ from: join(src, "broken.zip") }), who())).rejects.toThrow("not a zip");
    expect(s.ctx.workspaces.find("broken")).toBeNull();
    expect(await s.ctx.repos.exists("broken")).toBe(false);
  });

  test("from Git: a clean history comes in as it is, with the same commits", async () => {
    const repo = join(src, "clean");
    const { head } = makeGitRepo(repo, [
      { message: "One", files: { "a.md": "a\n" } },
      { message: "Two", files: { "b.md": "b\n" } },
    ], "trunk");
    const { imported } = await createWorkspace(s.ctx, "from-git", {}, sourceFrom({ git: repo }), who());
    expect(imported).toMatchObject({ kind: "git", commits: 2, files: 2, history: true, rewritten: false, head, skipped: [] });
    expect(imported.source).toEndWith("(trunk)");
    expect(await s.ctx.repos.head("from-git")).toBe(head);
  });

  test("from Git: only the first MiB of a rules file counts, and no more of it is read (2026-11-28)", async () => {
    const repo = join(src, "big-rules");
    // Past the first MiB, a rule that would leave docs/ out: it must not count
    const rules = "build/\n" + "#".repeat(2 * 1024 * 1024) + "\ndocs/\n";
    makeGitRepo(repo, [{ message: "Start", files: { ".fontegoignore": rules, "build/out.js": "x", "docs/a.md": "a\n" } }]);
    const { imported } = await createWorkspace(s.ctx, "from-big-rules", {}, sourceFrom({ git: repo, history: false }), who());
    // (the rules file itself is over this server's limit for a file, so it stays out too)
    expect(skippedCodes(imported)).toEqual({ "build/": "ignored", ".fontegoignore": "file_too_large" });
    expect(await tree("from-big-rules")).toContain("100644 docs/a.md");
  });

  test("from Git: a secret or a hook anywhere in the history is left out of every commit, and isn't stored", async () => {
    const repo = join(src, "dirty");
    const secret = "aws = AKIAABCDEFGHIJKLMNOP\n";
    makeGitRepo(repo, [
      { message: "Start", files: { "README.md": "# Start\n", ".fontegoignore": "build/\n" } },
      { message: "Oops", files: { "config.txt": secret, ".claude/settings.json": "{}", "build/out.js": "x" } },
      { message: "Fix", files: { "config.txt": "aws = (in the vault)\n" } },
    ]);
    const { imported } = await createWorkspace(s.ctx, "from-dirty", {}, sourceFrom({ git: repo }), who());
    expect(imported).toMatchObject({ commits: 3, history: true, rewritten: true });
    expect(skippedCodes(imported)).toEqual({ "config.txt": "secret_content", ".claude/settings.json": "path_rejected", "build/": "ignored" });
    expect(await tree("from-dirty")).toEqual(["100644 .fontegoignore", "100644 README.md", "100644 config.txt"]);
    const log = await s.ctx.repos.log("from-dirty", { rev: "main", limit: 10 });
    expect(log.map((c) => c.message)).toEqual(["Fix", "Oops", "Start"]);
    expect(log[0]!.author).toEqual({ name: "Bea", email: "bea@example.org" });
    // Neither the secret nor the hook is anywhere in the workspace's repository.
    const gitDir = join(s.dir, "repos", "from-dirty.git");
    for (const content of [secret, "{}"]) {
      const hash = (await git(["hash-object", "--stdin"], { input: content })).stdout;
      const r = await git(["cat-file", "-e", new TextDecoder().decode(hash).trim()], { gitDir, ok: [0, 1, 128] });
      expect(r.code).not.toBe(0);
    }
    expect(readdirSync(join(gitDir, "objects", "info"))).not.toContain("alternates");
  });

  test("from Git without its history: the last version as one commit; a repository that can't be cloned leaves nothing", async () => {
    const { imported } = await createWorkspace(s.ctx, "from-snapshot", {}, sourceFrom({ git: join(src, "dirty"), history: false }), who());
    expect(imported).toMatchObject({ commits: 1, history: false, files: 3 });
    await expect(createWorkspace(s.ctx, "from-nowhere", {}, sourceFrom({ git: join(src, "missing") }), who())).rejects.toThrow("Couldn't clone");
    expect(s.ctx.workspaces.find("from-nowhere")).toBeNull();
  });

  test("through the API: a template or an https repository, never a path on the server's disk", async () => {
    const r = await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "api-demo", template: "demo" });
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ slug: "api-demo", role: "admin", imported: { kind: "template", files: 11 } });
    const local = await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "api-local", git: join(src, "clean") });
    expect(local.status).toBe(400);
    expect(local.data.error.code).toBe("invalid_url");
    const both = await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "api-both", git: "https://example.org/x.git", template: "demo" });
    expect(both.status).toBe(400);
    const list = await s.call(s.adminToken, "GET", "/v1/templates");
    expect(list.data.templates).toContainEqual({ name: "demo", description: expect.any(String), from: "built-in", icon: "store", tags: ["example", "bakery"], folders: 2 });
    const ana = s.person("ana-import@example.org");
    expect((await s.call(ana.token, "GET", "/v1/templates")).status).toBe(403);
  });
});
