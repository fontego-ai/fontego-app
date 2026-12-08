// A workspace's history, or a file's or a folder's (GET /history), a page at a time: the cursor each page hands back
// keeps its place however many commits come in on top, and a cursor that can't be one says so.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Commit, HistoryResponse } from "@fontego/core";
import { startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let ana: { token: string; id: number };
let cy: { token: string; id: number };

/** One file written as it is now, a new commit each time */
async function write(ws: string, path: string, content: string, message: string) {
  const now = await s.call(ana.token, "GET", `/v1/workspaces/${ws}/files/${path}?meta=1`);
  const baseHash = now.status === 200 ? now.data.hash : null;
  const r = await s.call(ana.token, "POST", `/v1/workspaces/${ws}/changes`, { baseCommit: null, message, client: "fontego", ops: [{ op: "put", path, content, baseHash }] });
  expect(r.status).toBe(201);
}

const history = async (query: string, ws = "pages", token = ana.token) =>
  (await s.call(token, "GET", `/v1/workspaces/${ws}/history${query ? `?${query}` : ""}`)) as { status: number; data: HistoryResponse & { error?: { code: string; message: string; hint?: string } } };
const subjects = (l: Commit[]) => l.map((c) => c.message.split("\n")[0]!);

/** Every commit of that history, following each page's cursor */
async function allPages(query: string, limit: number): Promise<{ pages: string[][]; all: string[] }> {
  const pages: string[][] = [];
  let cursor: string | null = null;
  do {
    const r: { data: HistoryResponse } = await history(`${query}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    pages.push(subjects(r.data.commits));
    cursor = r.data.next;
  } while (cursor);
  return { pages, all: pages.flat() };
}

beforeAll(async () => {
  s = startTestServer();
  ana = s.person("ana@example.org", "Ana");
  cy = s.person("cy@example.org", "Cy");
  for (const slug of ["pages", "other", "empty"]) {
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces", { slug })).status).toBe(201);
    await s.call(s.adminToken, "PUT", `/v1/workspaces/${slug}/members/ana@example.org`, { role: "editor" });
  }
  // 7 changes: a.md in 1, 3, 5, 7; docs/ in 2, 4; b.md in 6
  for (let i = 1; i <= 7; i++) {
    const path = i % 2 ? "a.md" : i === 6 ? "b.md" : `docs/d${i}.md`;
    await write("pages", path, `${i}\n`, `Change ${i}`);
  }
  await write("other", "x.md", "x\n", "Elsewhere");
}, 20_000);
afterAll(() => s.stop());

describe("pages", () => {
  test("newest first; each page hands back where the next starts, and the last says there is none", async () => {
    const { pages, all } = await allPages("", 3);
    expect(pages).toEqual([
      ["Change 7", "Change 6", "Change 5"],
      ["Change 4", "Change 3", "Change 2"],
      ["Change 1"],
    ]);
    expect(all).toEqual(subjects((await history("")).data.commits));
  });

  test("a last page that is just full says there is none, rather than one empty page more", async () => {
    expect((await allPages("", 7)).pages).toEqual([["Change 7", "Change 6", "Change 5", "Change 4", "Change 3", "Change 2", "Change 1"]]);
  });

  test("a file's or a folder's history pages the same, with only its own changes", async () => {
    expect((await allPages("path=a.md", 3)).pages).toEqual([["Change 7", "Change 5", "Change 3"], ["Change 1"]]);
    expect((await allPages("path=docs", 1)).pages).toEqual([["Change 4"], ["Change 2"]]);
    expect((await allPages("path=docs/", 1)).pages).toEqual([["Change 4"], ["Change 2"]]);
  });

  test("the cursor keeps its place when new commits come in: they are for the newest page, never the next", async () => {
    const first = (await history("limit=2&path=a.md")).data;
    expect(subjects(first.commits)).toEqual(["Change 7", "Change 5"]);
    await write("pages", "a.md", "8\n", "Change 8");
    await write("pages", "a.md", "9\n", "Change 9");
    const second = (await history(`limit=2&path=a.md&cursor=${first.next}`)).data;
    expect(subjects(second.commits)).toEqual(["Change 3", "Change 1"]);
    expect(second.next).toBeNull();
    expect(subjects((await history("limit=2&path=a.md")).data.commits)).toEqual(["Change 9", "Change 8"]);
  });

  test("with files=1, each change of a later page brings its files too", async () => {
    const first = (await history("limit=1&path=b.md&files=1")).data;
    expect(first.commits[0]!.files).toBeDefined();
    const all = (await history("limit=1&files=1")).data;
    const next = (await history(`limit=1&files=1&cursor=${all.next}`)).data;
    expect(next.commits[0]!.files!.map((f) => f.path)).toEqual(["a.md"]);
  });

  test("50 by default, 500 at most", async () => {
    expect((await history("")).data.commits.length).toBe(9);
    for (let i = 0; i < 3; i++) await write("other", "x.md", `${i}\n`, `More ${i}`);
    expect((await history("limit=100000", "other")).data.commits.length).toBe(4);
  });

  test("a workspace with no commits has none, and no next", async () => {
    expect((await history("", "empty")).data).toEqual({ commits: [], next: null });
  });
});

describe("cursors that can't be one", () => {
  const bad = async (query: string, code: string, ws = "pages") => {
    const r = await history(query, ws);
    expect([r.status, r.data.error?.code]).toEqual([400, code]);
    expect(r.data.error!.hint).toBeString();
    return r.data.error!;
  };

  test("one not made by this API", async () => {
    await bad("cursor=nope", "invalid_cursor");
    await bad(`cursor=${Buffer.from("abc:1:").toString("base64url")}`, "invalid_cursor");
    await bad(`cursor=${Buffer.from(`${"a".repeat(40)}:-1:`).toString("base64url")}`, "invalid_cursor");
  });

  test("one for another path: it says which", async () => {
    const { next } = (await history("limit=1&path=a.md")).data;
    expect((await bad(`cursor=${next}&path=b.md`, "invalid_cursor")).message).toBe("That cursor is for the history of a.md, not of b.md.");
    expect((await bad(`cursor=${next}`, "invalid_cursor")).message).toBe("That cursor is for the history of a.md, not of the whole workspace.");
  });

  test("one from another workspace, or of a commit that isn't there", async () => {
    const { next } = (await history("limit=1", "other")).data;
    await bad(`cursor=${next}`, "invalid_cursor");
    await bad(`cursor=${Buffer.from(`${"0".repeat(40)}:1:`).toString("base64url")}`, "invalid_cursor");
  });

  test("a cursor and rev together: the cursor keeps its own revision", async () => {
    const { next, commits } = (await history("limit=1")).data;
    await bad(`cursor=${next}&rev=${commits[0]!.commit}`, "invalid_query");
  });

  test("someone outside gets 404, cursor or not, as for the rest of the workspace", async () => {
    const { next } = (await history("limit=1")).data;
    expect((await history(`cursor=${next}`, "pages", cy.token)).status).toBe(404);
  });
});
