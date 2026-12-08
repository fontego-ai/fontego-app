// One Bun for the whole repository: `engines.bun` in package.json names it, every workflow and Glama's build read it
// from there, and what can't read it says the same version: the image's base, the types and the setup in the docs.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const pkg = JSON.parse(read("package.json")) as { engines?: { bun?: string }; devDependencies: Record<string, string> };
const BUN = pkg.engines?.bun ?? "";

/** Every "Bun X.Y.Z" a text names, also as a link: [Bun](https://bun.sh) X.Y.Z */
const bunsNamed = (text: string) => [...text.matchAll(/\bBun\]?(?:\([^)]*\))? (\d+\.\d+\.\d+)/g)].map((m) => m[1]);

describe("the repository's Bun", () => {
  test("is one exact version, in engines.bun, and the types are that version's", () => {
    expect(BUN).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.devDependencies["@types/bun"]).toBe(BUN);
  });

  test("every workflow sets up the one a package.json names", () => {
    for (const file of readdirSync(join(ROOT, ".github/workflows")).filter((f) => f.endsWith(".yml"))) {
      const text = read(`.github/workflows/${file}`);
      const setups = text.split("\n").filter((l) => /uses: oven-sh\/setup-bun@/.test(l)).length;
      const fromFile = text.match(/^\s+bun-version-file: (\S+)$/gm) ?? [];
      expect([file, text.match(/^\s+bun-version: .*$/gm)]).toEqual([file, null]);
      expect([file, fromFile.length]).toEqual([file, setups]);
      // This repository's, or fontego-cli's for the CLA bot, which runs fontego-cli's script
      for (const line of fromFile) expect([file, line.trim()]).toEqual([file, expect.stringMatching(/^bun-version-file: (fontego-app\/)?package\.json$/)]);
    }
  });

  test("the image is built and runs with it", () => {
    const from = read("Dockerfile").match(/^FROM .*oven\/bun:\S+/gm) ?? [];
    expect(from.length).toBe(2);
    for (const line of from) expect(line).toEndWith(`oven/bun:${BUN}-slim`);
  });

  test("Glama's build installs it from package.json", () => {
    const install = read("scripts/glama/install.sh");
    expect(install).toContain(`engines?.bun' "$app/package.json"`);
    expect(install).not.toMatch(/bun@\d/);
  });

  test("the docs ask for it", () => {
    for (const file of ["AGENTS.md", "CONTRIBUTING.md", "docs/src/content/docs/self-hosting/install.md"]) {
      const named = bunsNamed(read(file));
      expect([file, named.length > 0, [...new Set(named)]]).toEqual([file, true, [BUN]]);
    }
  });
});

describe("what that Bun asks of the tests", () => {
  // Bun 1.4.5's expect(promise).resolves waits up to a second for each setImmediate its promise goes through
  // (oven-sh/bun#45020), and Playwright passes every message through one: the browser tests read with expect(await …)
  test("the browser tests never wait with expect(…).resolves or .rejects", () => {
    const dir = join(ROOT, "web/test");
    const found = readdirSync(dir)
      .filter((f) => f.endsWith(".browser.ts"))
      .flatMap((f) => read(`web/test/${f}`).split("\n").flatMap((line, i) => (/\.(resolves|rejects)\b/.test(line) ? [`web/test/${f}:${i + 1}`] : [])));
    expect(found).toEqual([]);
  });
});
