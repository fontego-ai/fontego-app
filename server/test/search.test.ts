// Searching a workspace: each line that has the text, or each file and how many of its lines have it, with the totals.
// An answer says when there is more than it holds, and the commit it searched, which rm --rev takes. Before
// (2026-11-29), counting the files that named a word took an agent five minutes of searches, folder by folder.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { renderOutput } from "@fontego/core";
import { OPERATIONS } from "../src/operations.ts";
import { startTestServer, type TestServer } from "./helpers.ts";

let s: TestServer;
let rev: string;
const search = async (query: string) => (await s.call(s.adminToken, "GET", `/v1/workspaces/notes/search?${query}`)).data;
const spec = OPERATIONS.find((o) => o.path === "/workspaces/{workspace}/search")!;
const text = (data: unknown) => renderOutput((spec.cli as { command: { output: any } }).command.output, data, {});

beforeAll(async () => {
  s = startTestServer();
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "notes" });
  const files: Record<string, string> = {
    "business/deals.md": "AppSumo launch\nno\nappsumo twice: AppSumo\n",
    "business/plan.md": "Plan\nThe APPSUMO list\n",
    "notes/2026-11.md": "met appsumo people\n",
    "notes/other.md": "nothing here\n",
    "many.md": Array.from({ length: 30 }, (_, i) => `AppSumo ${i}`).join("\n") + "\n",
  };
  const ops = Object.entries(files).map(([path, content]) => ({ op: "put", path, content, baseHash: null }));
  ops.push({ op: "put", path: "logo.bin", contentBase64: Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("AppSumo")]).toString("base64"), baseHash: null } as never);
  const r = await s.call(s.adminToken, "POST", "/v1/workspaces/notes/changes", { baseCommit: null, ops });
  rev = r.data.commit;
});
afterAll(() => s.stop());

describe("only the files, and how many lines of each have it", () => {
  test("each file in the order of the paths, its lines, and the totals; binaries left out, case ignored", async () => {
    const r = await search("q=appsumo&files=1");
    expect(r).toEqual({
      rev,
      hits: [
        { path: "business/deals.md", lines: 2 },
        { path: "business/plan.md", lines: 1 },
        { path: "many.md", lines: 30 },
        { path: "notes/2026-11.md", lines: 1 },
      ],
      complete: true,
      total: { files: 4, lines: 34 },
    });
    expect(text(r)).toBe("business/deals.md:2\nbusiness/plan.md:1\nmany.md:30\nnotes/2026-11.md:1\n\nFound in 4 file(s), on 34 line(s).");
  });

  test("past the limit the totals still count every file, and the answer says there is more", async () => {
    const r = await search("q=appsumo&files=1&limit=2");
    expect(r.hits.map((h: any) => h.path)).toEqual(["business/deals.md", "business/plan.md"]);
    expect([r.complete, r.total]).toEqual([false, { files: 4, lines: 34 }]);
    expect(text(r)).toContain("There is more: --limit N for more (at most 1000) or --path FOLDER for one folder.");
    expect((await search("q=appsumo&files=1&path=notes")).total).toEqual({ files: 1, lines: 1 });
    expect(text(await search("q=nowhere-to-be-found&files=1"))).toBe("(nothing found)\n\nFound in 0 file(s), on 0 line(s).");
  });
});

describe("each line, and whether that was all", () => {
  test("a search that holds everything says so, and the commit it searched", async () => {
    const r = await search("q=appsumo&path=business");
    expect(r).toEqual({
      rev,
      hits: [
        { path: "business/deals.md", line: 1, text: "AppSumo launch" },
        { path: "business/deals.md", line: 3, text: "appsumo twice: AppSumo" },
        { path: "business/plan.md", line: 2, text: "The APPSUMO list" },
      ],
      complete: true,
    });
    expect(text(r)).toBe("business/deals.md:1: AppSumo launch\nbusiness/deals.md:3: appsumo twice: AppSumo\nbusiness/plan.md:2: The APPSUMO list");
  });

  test("one cut at the limit says there is more, and that --files counts them; one file alone past the limit too", async () => {
    const cut = await search("q=appsumo&limit=3");
    expect([cut.hits.length, cut.complete]).toEqual([3, false]);
    expect(text(cut)).toEndWith(
      "\n\nThere is more: --limit N for more (at most 1000) or --path FOLDER for one folder. --files counts every file that has it and its lines.",
    );
    // many.md alone has 30 lines with it: git stops each file one past the limit, so the cut shows
    expect(await search("q=appsumo&path=many.md&limit=30")).toMatchObject({ complete: true });
    expect(await search("q=appsumo&path=many.md&limit=29")).toMatchObject({ complete: false });
    // Exactly as many as asked is all of it
    expect(await search("q=appsumo&path=business&limit=3")).toMatchObject({ complete: true });
  });

  test("an empty workspace has nothing, and no commit", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "empty" });
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/empty/search?q=any")).data).toEqual({ rev: null, hits: [], complete: true });
    expect((await s.call(s.adminToken, "GET", "/v1/workspaces/empty/search?q=any&files=1")).data).toEqual({ rev: null, hits: [], complete: true, total: { files: 0, lines: 0 } });
  });
});
