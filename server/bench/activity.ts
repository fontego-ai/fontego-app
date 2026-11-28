// How the activity and the last change of each entry cost at scale: 50 workspaces with their histories, read into
// the commit index, then pages of the activity with each filter, and /tree?last=1 cold and warm.
//
//   bun server/bench/activity.ts [workspaces=50] [commits per workspace=2000]
//
// Histories are made with git fast-import (one author per commit, a few files each), then imported the way an install
// does, so the index reads them as it would on a real server. Nothing outside a temporary folder is touched.

import { rmSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { buildContext, startServer } from "../src/server.ts";
import { git } from "../src/git.ts";
import { createWorkspace, sourceFrom } from "../src/workspaces/import.ts";
import { callApi, tempDir } from "../test/helpers.ts";

const WORKSPACES = Number(process.argv[2] ?? 50);
const COMMITS = Number(process.argv[3] ?? 2000);
const PEOPLE = ["ana", "bo", "cy", "dan", "eve"];

/** A Git repository with `commits` commits, a few files each, made in one fast-import. */
async function history(dir: string, seed: number) {
  await git(["init", "-q", "--bare", "-b", "main", dir]);
  const lines: string[] = [];
  let t = 1_700_000_000 + seed;
  for (let c = 1; c <= COMMITS; c++) {
    t += 600 + ((c * 7919 + seed) % 600);
    const who = PEOPLE[(c + seed) % PEOPLE.length]!;
    const msg = `Change ${c} of workspace ${seed}\n`;
    lines.push(`commit refs/heads/main\nmark :${c}\nauthor ${who} <${who}@example.org> ${t} +0000\ncommitter ${who} <${who}@example.org> ${t} +0000\n`);
    lines.push(`data ${Buffer.byteLength(msg)}\n${msg}`);
    if (c > 1) lines.push(`from :${c - 1}\n`);
    for (let f = 0; f < 1 + (c % 3); f++) {
      const path = `area${(c + f) % 10}/topic${(c * 31 + f) % 40}.md`;
      const body = `${c} ${f}\n`;
      lines.push(`M 100644 inline ${path}\ndata ${body.length}\n${body}\n`);
    }
    lines.push("\n");
  }
  const stream = lines.join("");
  await git(["fast-import", "--quiet"], { gitDir: dir, input: stream });
}

const time = async <T>(label: string, fn: () => Promise<T>, times = 1): Promise<T> => {
  let out!: T;
  const start = performance.now();
  for (let i = 0; i < times; i++) out = await fn();
  const ms = (performance.now() - start) / times;
  console.log(`${label.padEnd(58)} ${ms.toFixed(1).padStart(8)} ms${times > 1 ? ` (mean of ${times})` : ""}`);
  return out;
};

const dir = tempDir("fontego-bench-");
try {
  const config = loadConfig({ FONTEGO_DATA_DIR: join(dir, "data"), FONTEGO_PORT: "1", FONTEGO_HOST: "127.0.0.1" });
  config.port = 0;
  const ctx = buildContext(config);
  const server = startServer(ctx);
  const url = `http://127.0.0.1:${server.port}`;
  // Both signed in from a CLI, as people are: a token never acts as a server admin. Their sessions outlast the bench.
  const admin = ctx.users.create("admin@example.org", "Admin", true);
  const token = ctx.sessions.openCli(admin.id, "bench").tokens.accessToken;
  const ana = ctx.users.create("ana@example.org", "Ana");
  const anaToken = ctx.sessions.openCli(ana.id, "bench").tokens.accessToken;
  const who = { user: { id: admin.id, name: admin.name, email: admin.email }, by: null, client: "bench", agent: null };

  await time(`make ${WORKSPACES} histories of ${COMMITS} commits`, async () => {
    for (let w = 0; w < WORKSPACES; w++) await history(join(dir, "src", `w${w}.git`), w);
  });
  await time(`import them (the index reads each history)`, async () => {
    for (let w = 0; w < WORKSPACES; w++) {
      await createWorkspace(ctx, `w${w}`, {}, sourceFrom({ git: join(dir, "src", `w${w}.git`) }), who);
      if (w % 5 === 0) ctx.workspaces.setMember(ctx.workspaces.get(`w${w}`)!.id, ana.id, "reader");
    }
  });
  const rows = ctx.db.query("SELECT COUNT(*) AS n FROM commits").get() as { n: number };
  console.log(`commits in the index: ${rows.n}`);
  await time(`read one history of ${COMMITS} commits into the index again`, async () => {
    ctx.db.run("UPDATE commit_index SET head = NULL WHERE workspace_id = ?", [ctx.workspaces.get("w0")!.id]);
    ctx.db.run("DELETE FROM commits WHERE workspace_id = ?", [ctx.workspaces.get("w0")!.id]);
    await ctx.history.catchUp("w0");
  });
  await time("one write (the index takes its commit before the answer)", () =>
    callApi(url, token, "POST", "/v1/workspaces/w1/changes", { baseCommit: null, message: "Bench", ops: [{ op: "put", path: "bench.md", content: "b\n", baseHash: null }] }),
  );

  const page = (t: string, q: string) => callApi(url, t, "GET", `/v1/activity?${q}`).then((r) => {
    if (r.status !== 200) throw new Error(JSON.stringify(r.data));
    return r.data;
  });
  await time("GET /activity (server admin, first page of 30)", () => page(token, ""), 20);
  await time("GET /activity (server admin, files=1, limit=200)", () => page(token, "files=1&limit=200"), 20);
  // As deep as 20,000 changes, or the last page there is
  let deep: string = (await page(token, "limit=200")).next;
  for (let i = 0; i < 100; i++) {
    const next = (await page(token, `limit=200&cursor=${deep}`)).next;
    if (!next) break;
    deep = next;
  }
  await time("GET /activity (server admin, a page 20,000 changes deep)", () => page(token, `limit=30&cursor=${deep}`), 20);
  await time("GET /activity (a reader of 10 workspaces)", () => page(anaToken, ""), 20);
  await time("GET /activity?person=ana@example.org (server admin)", () => page(token, "person=ana@example.org"), 20);
  await time("GET /activity?kind=agents (server admin: none match)", () => page(token, "kind=agents"), 20);
  await time("GET /activity?workspace=w7", () => page(token, "workspace=w7"), 20);

  const tree = (q: string) => callApi(url, token, "GET", `/v1/workspaces/w3/tree?last=1${q}`).then((r) => r.data);
  await time("GET /tree?last=1 at the top, cold (one walk)", () => tree(""));
  await time("GET /tree?last=1 at the top, warm", () => tree(""), 20);
  await time("GET /tree?last=1&path=area4, warm", () => tree("&path=area4"), 20);
  await time("GET /tree?last=1&recursive=1 (every file), warm", () => tree("&recursive=1"), 5);
  await time("GET /history?files=1&limit=500", () => callApi(url, token, "GET", "/v1/workspaces/w3/history?files=1&limit=500"), 5);

  server.stop(true);
  ctx.db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
