// The docs can't quietly fall behind the code: every command, option, variable, route and link the pages mention must
// exist. The reference pages are generated (scripts/reference.ts); this checks the hand-written ones against the same
// code, and every page's links.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { BUILTINS } from "../../../fontego-cli/cli/src/builtins.ts";
import { apiPath, commandsManifest } from "../../server/src/http/manifest.ts";
import { OPERATIONS } from "../../server/src/operations.ts";
import { agentsPage, apiPage, cliPage, serverPage, slug } from "../scripts/reference.ts";

const APP = join(import.meta.dir, "../..");
const CONTENT = join(import.meta.dir, "../src/content/docs");

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : files(p, ext);
    return ext.test(e.name) ? [p] : [];
  });
}

/** The hand-written pages: everything but the generated reference. */
const written = files(CONTENT, /\.mdx?$/)
  .filter((p) => !relative(CONTENT, p).startsWith("reference/"))
  .map((p) => ({ name: relative(CONTENT, p), text: readFileSync(p, "utf8") }));

const generated = [
  { name: "reference/cli.md", text: cliPage() },
  { name: "reference/api.md", text: apiPage() },
  { name: "reference/server.md", text: serverPage() },
  { name: "reference/agents.md", text: agentsPage() },
];

/** The code in a page: fenced blocks and inline spans, line by line. */
function codeLines(md: string): string[] {
  const out: string[] = [];
  const fenced = /^```[^\n]*\n([\s\S]*?)^```/gm;
  for (const m of md.matchAll(fenced)) out.push(...m[1]!.split("\n"));
  const prose = md.replace(fenced, "");
  for (const m of prose.matchAll(/`([^`\n]+)`/g)) out.push(m[1]!);
  return out;
}

interface Spec {
  name: string;
  aliases?: string[];
  flags?: Array<{ name: string; short?: string }>;
}
const specs: Spec[] = [...BUILTINS, ...commandsManifest(OPERATIONS).commands];
const GLOBAL_FLAGS = new Set(["json", "instance", "help"]);

/** The command a `fontego ...` line runs: the longest run of words that names one. */
function commandOf(words: string[]): Spec | null {
  for (let n = Math.min(4, words.length); n >= 1; n--) {
    const name = words.slice(0, n).join(" ");
    const found = specs.find((s) => s.name === name || s.aliases?.includes(name));
    if (found) return found;
  }
  return null;
}

/** Every `fontego ...` invocation in a page's code, cut at comments, pipes and redirections. */
function invocations(md: string, program: string, lead = "(?:^|[\\s(])"): string[] {
  const out: string[] = [];
  const re = new RegExp(`${lead}${program} ([^#|;&<>]*)`, "g");
  for (const line of codeLines(md)) for (const m of line.matchAll(re)) out.push(m[1]!.trim());
  return out;
}

describe("the hand-written pages", () => {
  test("name commands and options that exist", () => {
    const problems: string[] = [];
    for (const page of written) {
      for (const inv of invocations(page.text, "fontego")) {
        // `scoop bucket add fontego <url>`: there fontego names a bucket, and no command of fontego starts with a URL.
        if (/^\S*:\/\//.test(inv)) continue;
        const words = inv.split(/\s+/).filter((w) => /^[a-z][a-z-]*$/.test(w));
        const spec = commandOf(words);
        if (!spec) {
          problems.push(`${page.name}: fontego ${inv}`);
          continue;
        }
        for (const f of inv.matchAll(/(?:^|\s)--([a-z][a-z-]*)/g)) {
          const flag = f[1]!;
          if (!GLOBAL_FLAGS.has(flag) && !spec.flags?.some((x) => x.name === flag)) problems.push(`${page.name}: fontego ${spec.name} has no --${flag}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test("name fontego-server commands that exist", () => {
    const help = Bun.spawnSync(["bun", join(APP, "server/src/main.ts"), "help"], { cwd: APP }).stdout.toString();
    const known = new Set([...help.matchAll(/^ {2}([a-z][a-z-]*)/gm)].map((m) => m[1]!));
    const problems = written.flatMap((page) =>
      invocations(page.text, "fontego-server", "(?:^\\s*|exec server )")
        .map((inv) => inv.split(/\s+/)[0]!)
        .filter((cmd) => !known.has(cmd))
        .map((cmd) => `${page.name}: fontego-server ${cmd}`),
    );
    expect(problems).toEqual([]);
  });

  test("name FONTEGO_ variables the code reads", () => {
    const sources = [
      ...files(join(APP, "server/src"), /\.ts$/),
      ...files(join(APP, "../fontego-cli/cli/src"), /\.ts$/),
      join(APP, "../fontego-cli/install.sh"),
      join(APP, "compose.yaml"),
    ]
      .map((p) => readFileSync(p, "utf8"))
      .join("\n");
    const problems = written.flatMap((page) =>
      [...new Set([...page.text.matchAll(/\bFONTEGO_[A-Z_]+[A-Z]\b/g)].map((m) => m[0]))]
        .filter((v) => !sources.includes(v))
        .map((v) => `${page.name}: ${v}`),
    );
    expect(problems).toEqual([]);
  });

  test("name API routes that exist", () => {
    const routes = new Set(OPERATIONS.map(apiPath));
    const problems = written.flatMap((page) =>
      codeLines(page.text)
        .flatMap((line) => [...line.matchAll(/(?:^|[\s"'(]|\.org)(\/v1(?:\/[A-Za-z0-9{}+_-]+)*)/g)].map((m) => m[1]!))
        .filter((r) => !routes.has(r))
        .map((r) => `${page.name}: ${r}`),
    );
    expect(problems).toEqual([]);
  });
});

describe("every page", () => {
  const pages = [...written, ...generated];
  const route = (name: string) => "/" + name.replace(/\.mdx?$/, "").replace(/(^|\/)index$/, "") + (name.match(/(^|\/)index\.mdx?$/) ? "" : "/");
  const anchors = new Map(pages.map((p) => [route(p.name).replace(/\/+/g, "/"), new Set([...p.text.matchAll(/^#{2,4} (.+)$/gm)].map((m) => slug(m[1]!)))]));

  test("links only to pages and headings that exist", () => {
    const problems: string[] = [];
    for (const page of pages) {
      for (const m of page.text.matchAll(/\]\((\/[^)\s]*)\)|href="(\/[^"]*)"/g)) {
        const target = (m[1] ?? m[2])!;
        const [path, hash] = target.split("#") as [string, string | undefined];
        const heads = anchors.get(path);
        if (!heads) problems.push(`${page.name}: ${target} (no such page)`);
        else if (hash && !heads.has(hash)) problems.push(`${page.name}: ${target} (no such heading)`);
      }
    }
    expect(problems).toEqual([]);
  });
});
