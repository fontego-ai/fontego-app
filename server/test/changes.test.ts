import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { blobHash, type ChangeSet } from "@fontego/core";
import { applyChangeSet, WriteQueue } from "../src/files/changes.ts";
import { ApiError } from "../src/errors.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import { GitDiskStore } from "../src/storage/git-disk.ts";
import { tempDir } from "./helpers.ts";

const dir = tempDir("fontego-changes-");
const store = new GitDiskStore(dir);
const queue = new WriteQueue();
const author = { name: "Ana", email: "ana@example.org" };
const h = (s: string) => blobHash(new TextEncoder().encode(s));
const WS = "w";

const apply = (req: Omit<ChangeSet, "message"> & { message?: string }) =>
  applyChangeSet(store, queue, WS, { message: "test", ...req }, author, { Client: "test" }, DEFAULT_POLICY);

async function read(path: string): Promise<string | null> {
  const head = await store.head(WS);
  const e = head ? await store.entry(WS, head, path) : null;
  return e ? new TextDecoder().decode(await store.readBlob(WS, e.hash)) : null;
}

async function expectError(p: Promise<unknown>, code: string): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe(code);
    return e as ApiError;
  }
  throw new Error(`expected ${code}`);
}

const DOC = "line 1\nline 2\nline 3\nline 4\nline 5\n";

beforeAll(async () => {
  await store.create(WS);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("change sets", () => {
  let base = "";

  test("creates files", async () => {
    const r = await apply({ baseCommit: null, ops: [{ op: "put", path: "doc.md", content: DOC, baseHash: null }] });
    expect(r.status).toBe("committed");
    expect(r.changes).toEqual([{ status: "put", path: "doc.md", hash: h(DOC) }]);
    base = r.commit;
  });

  test("sending the same new file again is a no-op, a different one conflicts", async () => {
    const same = await apply({ baseCommit: base, ops: [{ op: "put", path: "doc.md", content: DOC, baseHash: null }] });
    expect(same.status).toBe("unchanged");
    const e = await expectError(apply({ baseCommit: base, ops: [{ op: "put", path: "doc.md", content: "other", baseHash: null }] }), "conflict");
    expect((e.details as any).conflicts[0].reason).toBe("exists");
  });

  test("merges edits to different lines made from the same version", async () => {
    const mine = DOC.replace("line 1", "LINE ONE");
    const theirs = DOC.replace("line 5", "LINE FIVE");
    await apply({ baseCommit: base, ops: [{ op: "put", path: "doc.md", content: theirs, baseHash: h(DOC) }] });
    const r = await apply({ baseCommit: base, ops: [{ op: "put", path: "doc.md", content: mine, baseHash: h(DOC) }] });
    expect(r.changes[0]).toMatchObject({ path: "doc.md", merged: true });
    expect(await read("doc.md")).toBe(DOC.replace("line 1", "LINE ONE").replace("line 5", "LINE FIVE"));
  });

  test("the same lines changed on both sides is a conflict, and nothing is written", async () => {
    const now = (await read("doc.md"))!;
    const head = await store.head(WS);
    await apply({ baseCommit: head, ops: [{ op: "put", path: "doc.md", content: now.replace("line 3", "A"), baseHash: h(now) }] });
    const e = await expectError(
      apply({
        baseCommit: head,
        ops: [
          { op: "put", path: "doc.md", content: now.replace("line 3", "B"), baseHash: h(now) },
          { op: "put", path: "new.md", content: "should not land", baseHash: null },
        ],
      }),
      "conflict",
    );
    expect((e.details as any).conflicts).toHaveLength(1);
    expect((e.details as any).conflicts[0]).toMatchObject({ path: "doc.md", reason: "merge" });
    expect(await read("new.md")).toBeNull();
  });

  test("delete and move check the version they started from", async () => {
    await apply({ baseCommit: null, ops: [{ op: "put", path: "a.md", content: "a", baseHash: null }] });
    await expectError(apply({ baseCommit: null, ops: [{ op: "delete", path: "a.md", baseHash: h("old") }] }), "conflict");
    await apply({ baseCommit: null, ops: [{ op: "move", from: "a.md", to: "dir/b.md", baseHash: h("a") }] });
    expect(await read("a.md")).toBeNull();
    expect(await read("dir/b.md")).toBe("a");
    const r = await apply({ baseCommit: null, ops: [{ op: "delete", path: "dir/b.md", baseHash: h("a") }] });
    expect(r.changes).toEqual([{ status: "delete", path: "dir/b.md" }]);
    const again = await apply({ baseCommit: null, ops: [{ op: "delete", path: "dir/b.md", baseHash: h("a") }] });
    expect(again.status).toBe("unchanged");
  });

  test("a file can't go inside a file or replace a folder", async () => {
    await apply({ baseCommit: null, ops: [{ op: "put", path: "f.md", content: "f", baseHash: null }] });
    const e = await expectError(apply({ baseCommit: null, ops: [{ op: "put", path: "f.md/x.md", content: "x", baseHash: null }] }), "conflict");
    expect((e.details as any).conflicts[0].path).toBe("f.md/x.md");
    await apply({ baseCommit: null, ops: [{ op: "put", path: "folder/x.md", content: "x", baseHash: null }] });
    await expectError(apply({ baseCommit: null, ops: [{ op: "put", path: "folder", content: "x", baseHash: null }] }), "conflict");
    expect(await read("f.md")).toBe("f");
  });

  test("rejects paths that escape, duplicates and secrets", async () => {
    await expectError(apply({ baseCommit: null, ops: [{ op: "put", path: "../x", content: "x", baseHash: null }] }), "path_escapes");
    await expectError(apply({ baseCommit: null, ops: [{ op: "put", path: ".git/config", content: "x", baseHash: null }] }), "reserved_path");
    await expectError(
      apply({
        baseCommit: null,
        ops: [
          { op: "put", path: "d.md", content: "1", baseHash: null },
          { op: "put", path: "d.md", content: "2", baseHash: null },
        ],
      }),
      "duplicate_path",
    );
    await expectError(apply({ baseCommit: null, ops: [{ op: "put", path: "app/.env", content: "X=1", baseHash: null }] }), "secret_file");
    await expectError(
      apply({ baseCommit: null, ops: [{ op: "put", path: "k.md", content: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc", baseHash: null }] }),
      "secret_content",
    );
    const ok = await apply({ baseCommit: null, ops: [{ op: "put", path: ".env.example", content: "X=", baseHash: null }] });
    expect(ok.status).toBe("committed");
  });

  test("symlinks stay inside the workspace", async () => {
    await expectError(
      apply({ baseCommit: null, ops: [{ op: "put", path: "l", content: "../../etc/passwd", baseHash: null, mode: "120000" }] }),
      "path_escapes",
    );
    const r = await apply({ baseCommit: null, ops: [{ op: "put", path: "sub/CLAUDE.md", content: "../doc.md", baseHash: null, mode: "120000" }] });
    expect(r.status).toBe("committed");
  });

  test("however links combine: a -> ., b -> a/.. and c -> b/secret.txt can't be made, b refused by name", async () => {
    const link = (path: string, target: string) => ({ op: "put" as const, path, content: target, baseHash: null, mode: "120000" as const });
    const e = await expectError(apply({ baseCommit: null, ops: [link("a", "."), link("b", "a/.."), link("c", "b/secret.txt")] }), "path_escapes");
    // A refusal of one file, like the others: a 422 that names it, so sync sets it aside and sends the rest.
    expect([e.status, e.details]).toEqual([422, { path: "b" }]);
    for (const [target, code] of [["/home/ana", "invalid_symlink"], ["..\\secret", "invalid_symlink"], ["C:/Users", "invalid_symlink"], [".git/hooks/pre-commit", "reserved_path"]]) {
      const bad = await expectError(apply({ baseCommit: null, ops: [link("x", target!)] }), code!);
      expect([target, bad.status, bad.details]).toEqual([target, 422, { path: "x" }]);
    }
    expect(await read("a")).toBeNull();
  });

  test("moving a link checks it again from where it lands", async () => {
    await apply({ baseCommit: null, ops: [{ op: "put", path: "deep/up", content: "../doc.md", baseHash: null, mode: "120000" }] });
    const e = await expectError(apply({ baseCommit: null, ops: [{ op: "move", from: "deep/up", to: "up", baseHash: h("../doc.md") }] }), "path_escapes");
    expect(e.details).toEqual({ path: "up" });
  });

  test("binaries changed on both sides conflict", async () => {
    const v1 = Buffer.from([0, 1, 2]).toString("base64");
    const v2 = Buffer.from([0, 1, 3]).toString("base64");
    const v3 = Buffer.from([0, 1, 4]).toString("base64");
    await apply({ baseCommit: null, ops: [{ op: "put", path: "bin.dat", contentBase64: v1, baseHash: null }] });
    const b1 = blobHash(new Uint8Array([0, 1, 2]));
    await apply({ baseCommit: null, ops: [{ op: "put", path: "bin.dat", contentBase64: v2, baseHash: b1 }] });
    const e = await expectError(apply({ baseCommit: null, ops: [{ op: "put", path: "bin.dat", contentBase64: v3, baseHash: b1 }] }), "conflict");
    expect((e.details as any).conflicts[0].reason).toBe("binary");
  });

  test("concurrent writers are serialized and none is lost", async () => {
    const writes = Array.from({ length: 12 }, (_, i) =>
      apply({ baseCommit: null, ops: [{ op: "put", path: `many/${i}.md`, content: `${i}`, baseHash: null }] }),
    );
    const results = await Promise.all(writes);
    expect(results.every((r) => r.status === "committed")).toBe(true);
    const head = (await store.head(WS))!;
    expect((await store.tree(WS, head, "many", false)).length).toBe(12);
  });
});

describe("a file inside a file (2026-11-28)", () => {
  const NEST = "nest";
  const put = (path: string, content = "x\n") => ({ op: "put" as const, path, content, baseHash: null });
  const send = (ops: ChangeSet["ops"]) => applyChangeSet(store, queue, NEST, { message: "test", baseCommit: null, ops }, author, { Client: "test" }, DEFAULT_POLICY);
  const reasons = async (p: Promise<unknown>) => ((await expectError(p, "conflict")).details as any).conflicts.map((c: any) => [c.path, c.message]);
  beforeAll(() => store.create(NEST));

  test("in one change set, under a folder nobody has yet, one of them was lost: now it is a conflict", async () => {
    expect(await reasons(send([put("x/y"), put("x/y/z")]))).toEqual([["x/y/z", "x/y is a file in this change set; x/y/z can't be inside it."]]);
  });

  test("a file at the head is in the way of what goes inside it, unless the change set deletes it", async () => {
    await send([put("a/b"), put("deep/1/2/3/file")]);
    const head = (await store.head(NEST))!;
    const b = (await store.entry(NEST, head, "a/b"))!;
    const e = await expectError(send([put("a/b/c")]), "conflict");
    expect((e.details as any).conflicts).toEqual([{ path: "a/b/c", reason: "exists", currentHash: b.hash, message: "a/b is a file; a/b/c can't be inside it." }]);
    expect(await reasons(send([put("deep/1/2/3/file/more"), put("deep/1/x")]))).toEqual([["deep/1/2/3/file/more", "deep/1/2/3/file is a file; deep/1/2/3/file/more can't be inside it."]]);
    const r = await send([{ op: "delete", path: "a/b", baseHash: b.hash }, put("a/b/c")]);
    expect(r.status).toBe("committed");
  });

  test("folders hundreds deep are checked in a few reads, not a git call each (50 files took 42 s)", async () => {
    const chain = Array(300).fill("d").join("/");
    await send([put(`${chain}/first`)]);
    const t0 = performance.now();
    const r = await send(Array.from({ length: 50 }, (_, i) => put(`${chain}/${i}/f`)));
    expect(r.status).toBe("committed");
    expect(performance.now() - t0).toBeLessThan(3000);
  }, 20_000);
});

describe("both additions kept, in the paths a workspace lists as union (2026-11-29)", () => {
  const NOTES = "notes-union";
  const rules = { guard: () => {}, union: (path: string) => path.startsWith("notes/") };
  const send = (ops: ChangeSet["ops"]) => applyChangeSet(store, queue, NOTES, { message: "test", baseCommit: null, ops }, author, { Client: "test" }, DEFAULT_POLICY, () => rules);
  const text = async (path: string) => {
    const e = (await store.entry(NOTES, (await store.head(NOTES))!, path))!;
    return new TextDecoder().decode(await store.readBlob(NOTES, e.hash));
  };
  const LOG = "# Log\n\n## 2026-11-28\nFirst entry.\n";
  const DANIEL = "\n## 2026-11-29 Daniel\nAppSumo call.\n";
  const JOEL = "\n## 2026-11-29 Joel\nPricing page.\n";
  beforeAll(async () => {
    await store.create(NOTES);
    await send(["notes/log.md", "notes/edited.md", "other/log.md"].map((path) => ({ op: "put" as const, path, content: LOG, baseHash: null })));
  });

  test("two who add at the end at once both keep theirs, the workspace's first, as a merge", async () => {
    await send([{ op: "put", path: "notes/log.md", content: LOG + DANIEL, baseHash: h(LOG) }]);
    const r = await send([{ op: "put", path: "notes/log.md", content: LOG + JOEL, baseHash: h(LOG) }]);
    expect(r.changes).toEqual([{ status: "put", path: "notes/log.md", hash: h(LOG + DANIEL + JOEL), merged: true }]);
    expect(await text("notes/log.md")).toBe(LOG + DANIEL + JOEL);
  });

  test("if one of them took out or changed a line, it is a conflict as anywhere, and nothing is written", async () => {
    await send([{ op: "put", path: "notes/edited.md", content: LOG.replace("First entry.\n", "") + DANIEL, baseHash: h(LOG) }]);
    const now = await text("notes/edited.md");
    const e = await expectError(send([{ op: "put", path: "notes/edited.md", content: LOG + JOEL, baseHash: h(LOG) }]), "conflict");
    expect((e.details as any).conflicts[0]).toMatchObject({ path: "notes/edited.md", reason: "merge" });
    expect(await text("notes/edited.md")).toBe(now);
  });

  test("outside the list, two additions at the same place are a conflict, as before", async () => {
    await send([{ op: "put", path: "other/log.md", content: LOG + DANIEL, baseHash: h(LOG) }]);
    const e = await expectError(send([{ op: "put", path: "other/log.md", content: LOG + JOEL, baseHash: h(LOG) }]), "conflict");
    expect((e.details as any).conflicts[0]).toMatchObject({ path: "other/log.md", reason: "merge" });
    expect(await text("other/log.md")).toBe(LOG + DANIEL);
  });
});
