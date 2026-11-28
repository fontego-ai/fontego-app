// Editing one file by pieces, without a copy of the workspace: each old text, exactly as it is, becomes its new text.
// Nothing is written when an old text isn't there exactly once, and every rule of a write holds, because underneath
// it is one: roles, tokens, protected and rejected paths, secrets, size, archived workspaces, the change log, and the
// merge with whatever changed meanwhile.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applyEdits, EditMismatch, EditTooLarge, wellFormed } from "../src/files/edits.ts";
import { startTestServer, type TestServer } from "./helpers.ts";

describe("applyEdits", () => {
  const apply = (text: string, edits: Array<{ old: string; new: string; all?: boolean }>, max = 1 << 20) => applyEdits(text, edits, max);
  const mismatch = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      if (e instanceof EditMismatch) return { index: e.index, count: e.count, ...(e.overlapping ? { overlapping: true } : {}) };
      throw e;
    }
    throw new Error("no mismatch");
  };

  test("one exact piece becomes another; deleting is an empty new text", () => {
    expect(apply("- one\n- two\n", [{ old: "- two", new: "- two, by Ana" }])).toEqual({ text: "- one\n- two, by Ana\n", replaced: [1] });
    expect(apply("a\nb\nc\n", [{ old: "b\n", new: "" }]).text).toBe("a\nc\n");
  });

  test("a text that isn't there, or is there more than once, is a mismatch that says how many times", () => {
    expect(mismatch(() => apply("one\n", [{ old: "two", new: "2" }]))).toEqual({ index: 0, count: 0 });
    expect(mismatch(() => apply("x x x", [{ old: "x", new: "y" }]))).toEqual({ index: 0, count: 3 });
    // Overlapping places count: changing one or the other "aa" gives another text
    expect(mismatch(() => apply("aaa", [{ old: "aa", new: "b" }]))).toEqual({ index: 0, count: 1, overlapping: true });
    // How many are counted apart, as all would change them
    expect(mismatch(() => apply("aaaa", [{ old: "aa", new: "b" }]))).toEqual({ index: 0, count: 2 });
    // Exactly as it is: no case folding, no line endings made alike
    expect(mismatch(() => apply("Plan\r\n", [{ old: "Plan\n", new: "x" }])).count).toBe(0);
  });

  test("all changes every place, from the left, and says how many", () => {
    expect(apply("x x x", [{ old: "x", new: "y", all: true }])).toEqual({ text: "y y y", replaced: [3] });
    expect(apply("aaaa", [{ old: "aa", new: "b", all: true }])).toEqual({ text: "bb", replaced: [2] });
    expect(mismatch(() => apply("abc", [{ old: "x", new: "y", all: true }])).count).toBe(0);
  });

  test("the new text is written as it is: $ is no pattern", () => {
    expect(apply("price: X", [{ old: "X", new: "$& $1 $$" }]).text).toBe("price: $& $1 $$");
    expect(apply("X X", [{ old: "X", new: "$&$'", all: true }]).text).toBe("$&$' $&$'");
  });

  test("several edits apply in order, each on what the one before left, or none does", () => {
    const r = apply("alpha beta", [
      { old: "alpha", new: "gamma" },
      { old: "gamma beta", new: "gamma delta" },
    ]);
    expect(r).toEqual({ text: "gamma delta", replaced: [1, 1] });
    // The second can't find what the first took away
    expect(mismatch(() => apply("alpha beta", [{ old: "alpha", new: "x" }, { old: "alpha", new: "y" }]))).toEqual({ index: 1, count: 0 });
  });

  test("however the texts are made, the time grows with their length, never with their product", () => {
    const text = "a".repeat(4_000_000);
    const t = performance.now();
    // Counting all 3.8 million overlapping places of 200,000 "a" would compare 200,000 characters at each one: hours
    const old = "a".repeat(200_000);
    expect(mismatch(() => apply(text, [{ old, new: "b" }], 1 << 23))).toEqual({ index: 0, count: 20 });
    expect(apply(text, [{ old, new: "", all: true }], 1 << 23)).toEqual({ text: "", replaced: [20] });
    // A text that almost matches all along: the engine's indexOf takes minutes on it (33 s for a fifth of this)
    const almost = "a".repeat(200_000) + "b" + "a".repeat(200_000);
    expect(mismatch(() => apply(text, [{ old: almost, new: "x" }], 1 << 23)).count).toBe(0);
    expect(mismatch(() => apply(text, [{ old: almost, new: "x", all: true }], 1 << 23)).count).toBe(0);
    expect(performance.now() - t).toBeLessThan(2000);
    // Many places changed at once come out whole
    const many = apply("ab".repeat(100_000), [{ old: "b", new: "cd", all: true }], 1 << 23);
    expect([many.text.length, many.text.slice(0, 7), many.replaced]).toEqual([300_000, "acdacda", [100_000]]);
    // An old text longer than the file isn't in it
    expect(mismatch(() => apply("short", [{ old: "longer than that", new: "x" }])).count).toBe(0);
  });

  test("a result past the limit is refused before it is built, counted in UTF-8 bytes", () => {
    expect(() => apply("a".repeat(1000), [{ old: "a", new: "bb", all: true }], 1999)).toThrow(EditTooLarge);
    expect(apply("a".repeat(1000), [{ old: "a", new: "bb", all: true }], 2000).text.length).toBe(2000);
    // é is two bytes: 1000 of them are 2000 bytes, over a limit of 1999
    expect(() => apply("a".repeat(1000), [{ old: "a", new: "é", all: true }], 1999)).toThrow(EditTooLarge);
  });

  test("whole characters only: half of a surrogate pair is caught", () => {
    expect(wellFormed("emoji 😀, accents é")).toBe(true);
    expect(wellFormed("\ud83d")).toBe(false);
    expect(wellFormed("x\ude00")).toBe(false);
  });
});

let s: TestServer;
let ana: { token: string; id: number };
let carl: { token: string; id: number };
let outsider: { token: string; id: number };

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  carl = s.person("carl@example.org", "Carl");
  outsider = s.person("olga@example.org", "Olga");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "notes" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/notes/members/ana@example.org", { role: "editor" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/notes/members/carl@example.org", { role: "reader" });
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "other" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/other/members/ana@example.org", { role: "editor" });
});
afterAll(() => s.stop());

const request = (token: string, method: string, path: string, body: object, headers: Record<string, string> = {}) =>
  fetch(`${s.url}/v1/workspaces/notes/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, data: (await res.json()) as any }));
const edit = (token: string, path: string, body: object, headers: Record<string, string> = {}) => request(token, "PATCH", `files/${path}`, body, headers);
const write = (token: string, path: string, body: object) => request(token, "PUT", `files/${path}`, body);
const read = async (path: string) => (await s.call(ana.token, "GET", `/v1/workspaces/notes/files/${path}`)).data as string;
const meta = async (path: string) => (await s.call(ana.token, "GET", `/v1/workspaces/notes/files/${path}?meta=1`)).data as { hash: string; mode: string };
const hashOf = async (path: string) => (await meta(path)).hash;
const PLAN = "# Plan\n\n- one\n\n- two\n\n- three\n";

describe("editing a file by pieces", () => {
  test("an editor changes one piece; the answer gives the new hash and what each edit replaced", async () => {
    await write(ana.token, "plan.md", { content: PLAN });
    const r = await edit(ana.token, "plan.md", { old: "- two", new: "- two, by Ana" }, { "fontego-agent": "claude-code" });
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ status: "committed", replaced: [1], changes: [{ status: "put", path: "plan.md", hash: await hashOf("plan.md") }] });
    expect(await read("plan.md")).toBe("# Plan\n\n- one\n\n- two, by Ana\n\n- three\n");
  });

  test("the change log and the history say who, from which agent, with its message", async () => {
    const changes = (await s.call(s.adminToken, "GET", "/v1/admin/audit/changes?workspace=notes")).data.changes;
    expect(changes[0]).toMatchObject({ user: "ana@example.org", agent: "claude-code", files: 1 });
    const log = (await s.call(ana.token, "GET", "/v1/workspaces/notes/history?path=plan.md")).data.commits;
    expect(log[0].message).toStartWith("Edit plan.md");
    await edit(ana.token, "plan.md", { old: "- one", new: "- uno", message: "Spanish first" });
    expect((await s.call(ana.token, "GET", "/v1/workspaces/notes/history?path=plan.md")).data.commits[0].message).toStartWith("Spanish first");
    await edit(ana.token, "plan.md", { old: "- uno", new: "- one" });
  });

  test("a text that isn't there writes nothing, and says to read it again", async () => {
    const before = await hashOf("plan.md");
    const r = await edit(ana.token, "plan.md", { old: "- four", new: "- 4" });
    expect([r.status, r.data.error.code]).toEqual([409, "edit_not_found"]);
    expect(r.data.error.message).toBe("The old text isn't in plan.md. Nothing was written.");
    expect(r.data.error.hint).toContain("fontego cat notes plan.md --json");
    expect(r.data.error.details).toEqual({ index: 0, count: 0 });
    expect(await hashOf("plan.md")).toBe(before);
  });

  test("a text that is there more than once writes nothing, and says how many times; all changes every one", async () => {
    const r = await edit(ana.token, "plan.md", { old: "\n\n-", new: "\n-" });
    expect([r.status, r.data.error.code, r.data.error.details]).toEqual([409, "edit_not_unique", { index: 0, count: 3 }]);
    expect(r.data.error.message).toBe("The old text appears 3 times in plan.md. Nothing was written.");
    expect(r.data.error.hint).toContain("--all");
    await write(ana.token, "rule.md", { content: "Above\n---\nBelow\n" });
    const overlaps = await edit(ana.token, "rule.md", { old: "--", new: "==" });
    expect([overlaps.data.error.code, overlaps.data.error.details]).toEqual(["edit_not_unique", { index: 0, count: 1, overlapping: true }]);
    expect(overlaps.data.error.message).toBe("The old text appears more than once, in places that overlap, in rule.md. Nothing was written.");
    const all = await edit(ana.token, "plan.md", { old: "\n\n-", new: "\n-", all: true });
    expect([all.status, all.data.replaced]).toEqual([201, [3]]);
    expect(await read("plan.md")).toBe("# Plan\n- one\n- two, by Ana\n- three\n");
  });

  test("several edits apply in order in one commit, or none when one of them can't", async () => {
    const commits = async () => (await s.call(ana.token, "GET", "/v1/workspaces/notes/history?path=plan.md")).data.commits.length;
    const n = await commits();
    const before = await hashOf("plan.md");
    const bad = await edit(ana.token, "plan.md", { edits: [{ old: "- one", new: "- 1" }, { old: "- one", new: "- uno" }] });
    expect([bad.status, bad.data.error.code, bad.data.error.details]).toEqual([409, "edit_not_found", { index: 1, count: 0 }]);
    expect(bad.data.error.message).toBe("The old text of edit 2 of 2 isn't in plan.md after the edits before it. Nothing was written.");
    expect(await hashOf("plan.md")).toBe(before);
    const ok = await edit(ana.token, "plan.md", { edits: [{ old: "- one", new: "- 1" }, { old: "- 1\n- two", new: "- 1\n- 2" }, { old: "e", new: "E", all: true }] });
    expect([ok.status, ok.data.replaced]).toEqual([201, [1, 1, 2]]);
    // In a list, all is said in the edit itself, not with --all
    const twice = await edit(ana.token, "plan.md", { edits: [{ old: "- ", new: "* " }] });
    expect([twice.data.error.code, twice.data.error.hint]).toEqual(["edit_not_unique", 'Add some of the text around it so that it appears once, or add "all": true to that edit to change every one.']);
    expect(await read("plan.md")).toBe("# Plan\n- 1\n- 2, by Ana\n- thrEE\n");
    expect(await commits()).toBe(n + 1);
  });

  test("the same text again changes nothing and makes no commit", async () => {
    const r = await edit(ana.token, "plan.md", { old: "# Plan", new: "# Plan" });
    expect([r.status, r.data.status, r.data.changes, r.data.replaced]).toEqual([200, "unchanged", [], [1]]);
  });

  test("$ in the new text is written as it is", async () => {
    await edit(ana.token, "plan.md", { old: "# Plan", new: "# Plan ($& $1 $$)" });
    expect((await read("plan.md")).split("\n")[0]).toBe("# Plan ($& $1 $$)");
    await edit(ana.token, "plan.md", { old: "# Plan ($& $1 $$)", new: "# Plan" });
  });

  test("an executable file stays executable", async () => {
    await write(ana.token, "run.sh", { content: "#!/bin/sh\necho one\n", mode: "100755" });
    await edit(ana.token, "run.sh", { old: "one", new: "two" });
    expect(await meta("run.sh")).toMatchObject({ mode: "100755" });
    expect(await read("run.sh")).toBe("#!/bin/sh\necho two\n");
  });

  test("lines in CRLF: the hint says so when the old text came in LF", async () => {
    await write(ana.token, "windows.txt", { content: "first\r\nsecond\r\n" });
    const r = await edit(ana.token, "windows.txt", { old: "first\nsecond", new: "x" });
    expect(r.data.error.code).toBe("edit_not_found");
    expect(r.data.error.hint).toStartWith("windows.txt ends its lines with CRLF (\\r\\n) and your old text with LF");
    expect((await edit(ana.token, "windows.txt", { old: "first\r\nsecond", new: "one\r\ntwo" })).status).toBe(201);
    expect(await read("windows.txt")).toBe("one\r\ntwo\r\n");
  });
});

describe("what to send", () => {
  const code = async (body: object) => (await edit(ana.token, "plan.md", body)).data.error;

  test("one edit or a list, never both nor neither; old without new is an error, never a deletion", async () => {
    expect((await code({})).code).toBe("edit_required");
    expect((await code({ old: "# Plan", new: "x", edits: [{ old: "a", new: "b" }] })).code).toBe("edit_mixed");
    const noNew = await code({ old: "# Plan" });
    expect([noNew.code, noNew.message]).toEqual(["new_required", 'Say what the old text becomes: --new TEXT ("" deletes it).']);
    expect(noNew.hint).toContain("--edits FILE");
    expect(await read("plan.md")).toStartWith("# Plan\n");
  });

  test("an empty old text, an empty list or too many edits: the hint names the option", async () => {
    const empty = await code({ old: "", new: "x" });
    expect([empty.code, empty.hint]).toEqual(["invalid_body", "fontego help edit says what --old takes."]);
    expect((await code({ edits: [] })).hint).toBe("fontego help edit says what --edits takes.");
    const inside = await code({ edits: [{ old: "", new: "x" }] });
    expect([inside.message, inside.hint]).toEqual(["body edits.0.old: can't be empty: say which text to change.", "fontego help edit says what --edits takes."]);
    expect((await code({ edits: Array.from({ length: 101 }, () => ({ old: "a", new: "b" })) })).message).toContain("at most 100 edits");
    // What fontego 0.1.0 sends for --edits FILE: the file in base64. It says what to do
    const old = await code({ edits: Buffer.from('[{"old": "a", "new": "b"}]').toString("base64") });
    expect([old.message, old.hint]).toEqual([
      "body edits: must be a list of edits, not a string (a fontego older than edit sends --edits so: update it, npm i -g fontego, or use --old and --new).",
      "fontego help edit says what --edits takes.",
    ]);
  });

  test("half of a character is refused, before anything is read", async () => {
    const r = await fetch(`${s.url}/v1/workspaces/notes/files/plan.md`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${ana.token}`, "content-type": "application/json" },
      body: '{"old": "\\ud83d", "new": "x"}',
    });
    expect([r.status, ((await r.json()) as any).error.code]).toEqual([400, "invalid_text"]);
  });

  test("a file that isn't there, a folder, a file that isn't text, a symlink", async () => {
    const missing = await edit(ana.token, "nope.md", { old: "a", new: "b" });
    expect([missing.status, missing.data.error.hint]).toEqual([404, "To create it: fontego write notes nope.md < FILE"]);
    await write(ana.token, "docs/a.md", { content: "a\n" });
    expect((await edit(ana.token, "docs", { old: "a", new: "b" })).data.error.code).toBe("is_folder");
    await write(ana.token, "logo.bin", { contentBase64: Buffer.from([0, 1, 2, 255]).toString("base64") });
    const binary = await edit(ana.token, "logo.bin", { old: "\u0001", new: "x" });
    expect([binary.status, binary.data.error.code, binary.data.error.message]).toEqual([422, "not_text", "logo.bin isn't text (UTF-8), so it can't be edited by pieces."]);
    // Not through fontego write, which sends only text: through sync, or the API with contentBase64
    expect(binary.data.error.hint).toBe("Change it in a synced copy (fontego clone, then fontego sync), or write it whole through the API with contentBase64 (and mode, for a link).");
    // Not a refused file: the exit code is an error (1), not "not allowed" (5)
    expect(binary.data.error.details?.path).toBeUndefined();
    await write(ana.token, "latin1.txt", { contentBase64: Buffer.from([0x63, 0x61, 0x66, 0xe9]).toString("base64") });
    expect((await edit(ana.token, "latin1.txt", { old: "caf", new: "x" })).data.error.code).toBe("not_text");
    await write(ana.token, "link.md", { content: "plan.md", mode: "120000" });
    const link = await edit(ana.token, "link.md", { old: "plan", new: "other" });
    expect([link.data.error.code, link.data.error.message]).toEqual(["not_text", "link.md is a symbolic link, so it can't be edited by pieces."]);
  });
});

describe("who can, and the rules of every write", () => {
  test("a reader can't; someone outside doesn't even see it; a token only if it writes", async () => {
    expect((await edit(carl.token, "plan.md", { old: "# Plan", new: "# Carl" })).status).toBe(403);
    const out = await edit(outsider.token, "plan.md", { old: "# Plan", new: "# Olga" });
    expect([out.status, out.data.error.code]).toEqual([404, "not_found"]);
    const reads = await edit(s.token(ana.id, { workspaces: ["notes"], access: "read" }), "plan.md", { old: "# Plan", new: "# Token" });
    expect([reads.status, reads.data.error.code]).toEqual([403, "token_scope"]);
    const elsewhere = await edit(s.token(ana.id, { workspaces: ["other"], access: "write" }), "plan.md", { old: "# Plan", new: "# Token" });
    expect(elsewhere.status).toBe(404);
    const writes = await edit(s.token(ana.id, { workspaces: ["notes"], access: "write" }), "plan.md", { old: "# Plan", new: "# Plan by token" });
    expect(writes.status).toBe(201);
    expect(await read("plan.md")).toStartWith("# Plan by token\n");
  });

  test("a protected path takes its admins only; a rejected one, nobody", async () => {
    await write(s.adminToken, "AGENTS.md", { content: "# Rules\n\nBe kind.\n" });
    const r = await edit(ana.token, "AGENTS.md", { old: "Be kind.", new: "Be quick." });
    expect([r.status, r.data.error.code, r.data.error.details.path]).toEqual([422, "path_protected", "AGENTS.md"]);
    // Said before the old text is looked for: a mistyped one doesn't send her to read it again for nothing
    expect((await edit(ana.token, "AGENTS.md", { old: "Be knid.", new: "Be quick." })).data.error.code).toBe("path_protected");
    expect((await edit(ana.token, "agents/AGENTS.md", { old: "x", new: "y" })).data.error.code).toBe("path_protected");
    expect((await edit(s.adminToken, "AGENTS.md", { old: "Be kind.", new: "Be kind and quick." })).status).toBe(201);
    // A token never writes a protected path, even its admin's
    const admins = s.token(s.ctx.users.byEmail("admin@example.org")!.id, { workspaces: "all", access: "write" });
    expect((await edit(admins, "AGENTS.md", { old: "quick", new: "fast" })).data.error.code).toBe("path_protected");
    // A rejected file already there (made before the rule) can't be edited either
    await write(ana.token, "tools.json", { content: '{"a": 1}\n' });
    await s.call(s.adminToken, "PUT", "/v1/workspaces/notes/paths/rejected/tools.json");
    expect((await edit(s.adminToken, "tools.json", { old: "1", new: "2" })).data.error.code).toBe("path_rejected");
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/notes/paths/rejected/tools.json");
  });

  test("a secret the new text brings is refused, and so is a file that would grow past the limit", async () => {
    const secret = await edit(ana.token, "plan.md", { old: "- 1", new: `- key AKIA${"A".repeat(16)}` });
    expect([secret.status, secret.data.error.code]).toEqual([422, "secret_content"]);
    const max = s.ctx.config.policy.maxFileBytes;
    await write(ana.token, "big.txt", { content: "x".repeat(1024) });
    const big = await edit(ana.token, "big.txt", { old: "x", new: "y".repeat(Math.ceil(max / 1024) + 1), all: true });
    expect([big.status, big.data.error.code, big.data.error.details.path]).toEqual([422, "file_too_large", "big.txt"]);
    expect(await read("big.txt")).toBe("x".repeat(1024));
  });

  test("an archived workspace takes no edit", async () => {
    await s.call(s.adminToken, "PUT", "/v1/admin/workspaces/notes/archived");
    expect((await edit(ana.token, "plan.md", { old: "# Plan", new: "# Late" })).data.error.code).toBe("archived");
    await s.call(s.adminToken, "DELETE", "/v1/admin/workspaces/notes/archived");
  });
});

describe("a change that came in meanwhile", () => {
  const TEXT = "# Shop\n\nOpening hours: 9 to 5.\n\nPrices: list in prices.md.\n\nContact: ana@example.org.\n";

  test("with --base, the edits apply to the version read and are merged with what changed since", async () => {
    await write(ana.token, "shop.md", { content: TEXT });
    const seen = await hashOf("shop.md");
    // Someone else changes another line, and adds a second "9 to 5" the agent never saw
    await edit(s.adminToken, "shop.md", { old: "Contact: ana@example.org.", new: "Contact: shop@example.org.\n\nSaturdays: 9 to 5." });
    // Without --base the text the agent chose is now there twice
    expect((await edit(ana.token, "shop.md", { old: "9 to 5", new: "9 to 6" })).data.error.code).toBe("edit_not_unique");
    // With it, it is once where the agent read it, and the other change stays
    const r = await edit(ana.token, "shop.md", { old: "9 to 5", new: "9 to 6", baseHash: seen });
    expect([r.status, r.data.changes[0].merged]).toEqual([201, true]);
    expect(await read("shop.md")).toBe("# Shop\n\nOpening hours: 9 to 6.\n\nPrices: list in prices.md.\n\nContact: shop@example.org.\n\nSaturdays: 9 to 5.\n");
  });

  test("with --base, a change to the same lines is a conflict, and nothing is written", async () => {
    const seen = await hashOf("shop.md");
    await edit(s.adminToken, "shop.md", { old: "Opening hours: 9 to 6.", new: "Opening hours: 10 to 6." });
    const now = await hashOf("shop.md");
    const r = await edit(ana.token, "shop.md", { old: "Opening hours: 9 to 6.", new: "Opening hours: 8 to 6.", baseHash: seen });
    expect([r.status, r.data.error.code, r.data.error.details.conflicts[0].reason]).toEqual([409, "conflict", "merge"]);
    expect(r.data.error.hint).toBe("Read it again (fontego cat notes shop.md --json gives its content and hash) and make your edits on that version, with its hash as --base.");
    expect(await hashOf("shop.md")).toBe(now);
  });

  test("a base the workspace doesn't have, and a file deleted since it was read", async () => {
    const unknown = await edit(ana.token, "shop.md", { old: "Shop", new: "Store", baseHash: "0".repeat(40) });
    expect([unknown.status, unknown.data.error.code]).toEqual([409, "unknown_base"]);
    // An empty one is no base, not "the latest"
    expect((await edit(ana.token, "shop.md", { old: "Shop", new: "Store", baseHash: "" })).data.error.code).toBe("unknown_base");
    const seen = await hashOf("shop.md");
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/notes/files/shop.md", { baseHash: seen });
    const gone = await edit(ana.token, "shop.md", { old: "Shop", new: "Store", baseHash: seen });
    expect([gone.status, gone.data.error.details.conflicts[0].reason]).toEqual([409, "missing"]);
    expect(gone.data.error.hint).toContain("fontego log notes shop.md");
  });

  test("without --base, a write that lands between reading the file and committing is merged", async () => {
    await write(ana.token, "race.md", { content: TEXT });
    const repos = s.ctx.repos;
    const readBlob = repos.readBlob.bind(repos);
    let meddle = true;
    // The edit has read the file; before it commits, someone else's write goes in
    repos.readBlob = async (ws: string, hash: string) => {
      const bytes = await readBlob(ws, hash);
      if (meddle && ws === "notes") {
        meddle = false;
        await edit(s.adminToken, "race.md", { old: "Contact: ana@example.org.", new: "Contact: race@example.org." });
      }
      return bytes;
    };
    try {
      const r = await edit(ana.token, "race.md", { old: "# Shop", new: "# The shop" });
      expect([r.status, r.data.changes[0].merged]).toEqual([201, true]);
    } finally {
      repos.readBlob = readBlob;
    }
    expect(meddle).toBe(false);
    expect(await read("race.md")).toBe(TEXT.replace("# Shop", "# The shop").replace("ana@example.org", "race@example.org"));
  });
});
