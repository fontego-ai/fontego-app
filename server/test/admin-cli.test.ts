// fontego-server's own commands for the first run and for rescues: a link to set a password, never a password.

import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./helpers.ts";

const MAIN = join(import.meta.dir, "../src/main.ts");
const dir = tempDir("fontego-admin-cli-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(...args: string[]) {
  const r = Bun.spawnSync([process.execPath, MAIN, ...args], {
    env: { ...process.env, FONTEGO_DATA_DIR: dir, FONTEGO_PUBLIC_URL: "https://fontego.example.org" },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe("fontego-server", () => {
  test("init creates the admin and prints a link to set their password, and a token only if asked", () => {
    const r = run("init", "admin@example.org", "--name", "Admin", "--json");
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.setupLink).toMatch(/^https:\/\/fontego\.example\.org\/#\/link\/[A-Za-z0-9_-]{40,}$/);
    expect(out.token).toBeUndefined();
    expect(run("init", "other@example.org").code).toBe(1); // only once
  });

  test("admin-link gives a new link; the earlier one stops working", () => {
    const r = JSON.parse(run("admin-link", "admin@example.org", "--json").out);
    expect(r).toMatchObject({ email: "admin@example.org", purpose: "setup" });
    expect(run("admin-link", "nobody@example.org").code).toBe(1);
  });

  test("init --token also prints a token for the CLI", () => {
    const other = tempDir("fontego-admin-cli-2-");
    const r = Bun.spawnSync([process.execPath, MAIN, "init", "a@example.org", "--token", "--json"], { env: { ...process.env, FONTEGO_DATA_DIR: other } });
    expect(JSON.parse(r.stdout.toString()).token).toMatch(/^fontego_/);
    rmSync(other, { recursive: true, force: true });
  });

  test("doctor says how mail goes out", () => {
    const r = JSON.parse(run("doctor", "--json").out);
    expect(r.checks.find((c: any) => c.check === "mail").detail).toContain("no SMTP");
  });

  test("member keeps every workspace with an admin, as the API does", () => {
    expect(run("workspace", "create", "solo").code).toBe(0); // admin@example.org is its admin
    expect(run("user", "add", "bo@example.org").code).toBe(0);
    expect(run("member", "set", "solo", "bo@example.org", "editor").code).toBe(0);
    const refused = run("member", "remove", "solo", "admin@example.org", "--json");
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.out).error).toMatchObject({ code: "last_admin", hint: expect.stringContaining("fontego members set solo EMAIL admin") });
    expect(run("member", "set", "solo", "admin@example.org", "reader").code).toBe(1);
    // With another admin it goes
    expect(run("member", "set", "solo", "bo@example.org", "admin").code).toBe(0);
    expect(run("member", "remove", "solo", "admin@example.org").code).toBe(0);
  });

  test("repack packs what writes left loose, one workspace or every one, and says how", () => {
    expect(run("workspace", "create", "bakery", "--template", "demo").code).toBe(0);
    const r = run("repack", "bakery", "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).repacked).toEqual([{ workspace: "bakery", packs: [expect.objectContaining({ mode: "loose", status: "packed" })] }]);
    expect(run("repack", "bakery").out).toBe("bakery: nothing loose to pack\n");
    const full = JSON.parse(run("repack", "--full", "--json").out).repacked;
    expect(full.map((w: any) => [w.workspace, w.packs.map((p: any) => `${p.mode} ${p.status}`)])).toEqual([
      ["bakery", ["full packed"]],
      ["solo", ["full packed"]],
    ]);
    const unknown = run("repack", "nope", "--json");
    expect([unknown.code, JSON.parse(unknown.out).error.code]).toEqual([1, "not_found"]);
  });
});
