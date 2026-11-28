// What keeps the server standing and its answers inert when it faces the internet: password checks wait their turn,
// anonymous callers have a budget per address (the proxy's header when the config trusts one), other sites can't
// post a body to the API, file bytes never run in the browser, and nothing is for search engines.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AttemptLimiter } from "../src/accounts/limiter.ts";
import { ApiError } from "../src/errors.ts";
import { addressKey } from "../src/http/client-ip.ts";
import { ANONYMOUS_CALLS, BIG_BODIES } from "../src/http/router.ts";
import { isPrivateAddress } from "../src/network.ts";
import { git } from "../src/git.ts";
import { around, SEARCH_CONTEXT } from "../src/storage/git-disk.ts";
import { canonicalGitUrl, publicHost } from "../src/workspaces/git-source.ts";
import { WorkGate } from "../src/work-gate.ts";
import { startTestServer, type TestServer } from "./helpers.ts";

describe("heavy work waits its turn (password checks, photos)", () => {
  test("no more than the gate's concurrency run at once, and the rest queue", async () => {
    const gate = new WorkGate(2, 10, "busy");
    let running = 0;
    let peak = 0;
    const job = () =>
      gate.run(async () => {
        peak = Math.max(peak, ++running);
        await Bun.sleep(10);
        running--;
        return "done";
      });
    const out = await Promise.all(Array.from({ length: 8 }, job));
    expect(out).toEqual(Array(8).fill("done"));
    expect(peak).toBe(2);
    expect(gate.load).toEqual({ running: 0, waiting: 0 });
  });

  test("past the queue, the server says it is busy instead of piling up memory", async () => {
    const gate = new WorkGate(1, 2, "busy");
    const slow = () => gate.run(() => Bun.sleep(30));
    const results = await Promise.allSettled([slow(), slow(), slow(), slow()]);
    const refused = results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toBeInstanceOf(ApiError);
    expect((refused[0] as ApiError).status).toBe(503);
    // A failing job gives its turn back too.
    await expect(gate.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(gate.load).toEqual({ running: 0, waiting: 0 });
  });
});

describe("counting by address", () => {
  test("an IPv6 address counts as its /64; IPv4, and IPv4 inside IPv6, as itself", () => {
    expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:db8:1:2::9")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
  });

  test("the limiter forgets the keys seen longest ago instead of growing without end", () => {
    const l = new AttemptLimiter(3, 60_000, 100);
    for (let i = 0; i < 20_000; i++) l.fail(`k${i}`);
    expect(l.size).toBeLessThanOrEqual(10_000);
    l.fail("again");
    for (let i = 0; i < 3; i++) l.fail("again");
    expect(l.wait("again")).toBeGreaterThan(0);
  });
});

describe("anonymous callers", () => {
  let s: TestServer;
  let viaProxy: TestServer;
  const saved = { ...ANONYMOUS_CALLS };
  beforeAll(() => {
    ANONYMOUS_CALLS.max = 5;
    s = startTestServer();
    viaProxy = startTestServer({ env: { FONTEGO_CLIENT_IP_HEADER: "cf-connecting-ip" } });
    Object.assign(ANONYMOUS_CALLS, saved);
  });
  afterAll(() => {
    s.stop();
    viaProxy.stop();
  });

  const accessRows = (t: TestServer) => (t.ctx.db.query("SELECT COUNT(*) AS n FROM access_log").get() as { n: number }).n;

  test("routes that don't exist leave no trace when nobody is signed in", async () => {
    const before = accessRows(s);
    for (let i = 0; i < 3; i++) expect((await fetch(`${s.url}/v1/nope-${i}`)).status).toBe(404);
    expect(accessRows(s)).toBe(before);
    // Signed in, it is still logged: that is someone to ask about it.
    expect((await s.call(s.adminToken, "GET", "/v1/nope")).status).toBe(404);
    expect(accessRows(s)).toBe(before + 1);
  });

  test("past the budget, an address waits, and its calls aren't logged", async () => {
    const r = await fetch(`${s.url}/v1/health`);
    expect([200, 429]).toContain(r.status);
    let last = r;
    for (let i = 0; i < 5; i++) last = await fetch(`${s.url}/v1/health`);
    expect(last.status).toBe(429);
    expect(((await last.json()) as any).error.code).toBe("too_many_requests");
    const before = accessRows(s);
    await fetch(`${s.url}/v1/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(accessRows(s)).toBe(before);
    // Someone with a credential isn't counted against it.
    expect((await s.call(s.adminToken, "GET", "/v1/me")).status).toBe(200);
  });

  test("behind a proxy the config trusts, each caller counts by the proxy's header", async () => {
    const from = (ip: string) => fetch(`${viaProxy.url}/v1/health`, { headers: { "cf-connecting-ip": ip } });
    for (let i = 0; i < 5; i++) expect((await from("198.51.100.1")).status).toBe(200);
    expect((await from("198.51.100.1")).status).toBe(429);
    expect((await from("198.51.100.2")).status).toBe(200);
  });

  test("without that config the header means nothing: everyone is the connection's address", async () => {
    // s has spent its budget for 127.0.0.1 above; a forged header doesn't buy a new one.
    expect((await fetch(`${s.url}/v1/health`, { headers: { "cf-connecting-ip": "198.51.100.9" } })).status).toBe(429);
  });
});

describe("a credential that doesn't work is no one (2026-11-28)", () => {
  // Before, any Authorization or cookie header, made up, skipped the budget: anyone could fill the access log and the
  // device codes without end. Now a call counts as signed in only when its credential works.
  let s: TestServer;
  const saved = { ...ANONYMOUS_CALLS };
  beforeAll(() => {
    ANONYMOUS_CALLS.max = 5;
    s = startTestServer();
    Object.assign(ANONYMOUS_CALLS, saved);
  });
  afterAll(() => s.stop());

  const count = (table: string) => (s.ctx.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

  test("a made-up bearer or cookie spends the same budget as nothing at all", async () => {
    const logged = count("access_log");
    const grants = count("oauth_grants");
    const junk: Array<Record<string, string>> = [{ authorization: "Bearer made-up" }, { cookie: "fontego_session=made-up" }, { authorization: "Bearer fontego_pat_made-up" }];
    const statuses: number[] = [];
    for (let i = 0; i < 9; i++) statuses.push((await fetch(`${s.url}/v1/nope-${i}`, { headers: junk[i % 3] })).status);
    expect(statuses).toEqual([404, 404, 404, 404, 404, 429, 429, 429, 429]);
    const device = await fetch(`${s.url}/v1/oauth/device`, {
      method: "POST",
      headers: { authorization: "Bearer made-up", "content-type": "application/json" },
      body: JSON.stringify({ client_id: "fontego-cli", machine: "laptop" }),
    });
    expect(device.status).toBe(429);
    expect(count("access_log")).toBe(logged);
    expect(count("oauth_grants")).toBe(grants);
    // At /mcp too
    const mcp = await fetch(`${s.url}/mcp`, { method: "POST", headers: { authorization: "Bearer made-up", "content-type": "application/json" }, body: "{}" });
    expect(mcp.status).toBe(429);
    // A credential that works is someone, whatever the address spent
    expect((await s.call(s.adminToken, "GET", "/v1/me")).status).toBe(200);
  });
});

describe("what a body may hold (2026-11-28)", () => {
  // Before, every route read up to 64 MiB of body, from anyone, before looking at it: four anonymous sign-ins of 60 MB
  // at once took the server to 1.2 GB, past the container's memory.
  let s: TestServer;
  beforeAll(async () => {
    s = startTestServer();
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "big" });
  });
  afterAll(() => s.stop());

  const MIB = 1024 * 1024;
  const padded = (n: number) => JSON.stringify({ email: "admin@example.org", password: "x".repeat(n) });

  test("an operation that carries no files takes at most a MiB, refused by its length before it is read", async () => {
    const r = await fetch(`${s.url}/v1/session`, { method: "POST", headers: { "content-type": "application/json" }, body: padded(2 * MIB) });
    expect(r.status).toBe(413);
    expect(((await r.json()) as any).error.code).toBe("body_too_large");
    const form = await fetch(`${s.url}/v1/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `grant_type=refresh_token&refresh_token=${"x".repeat(2 * MIB)}` });
    expect(form.status).toBe(413);
    const signedIn = await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "other", description: "x".repeat(2 * MIB) });
    expect(signedIn.status).toBe(413);
  });

  test("a body without a length is cut as soon as it passes", async () => {
    let sent = 0;
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"email":"admin@example.org","password":"'));
      },
      pull(c) {
        // Endless: only the server stopping reading ends it
        sent += chunk.length;
        if (sent > 64 * MIB) return c.close();
        c.enqueue(chunk);
      },
    });
    // On a server of its own: the client keeps the connection it was still sending on, and it is no use for another call
    const own = startTestServer();
    try {
      const r = await fetch(`${own.url}/v1/session`, { method: "POST", headers: { "content-type": "application/json" }, body: stream });
      expect(r.status).toBe(413);
      expect(sent).toBeLessThan(16 * MIB);
    } finally {
      own.stop();
    }
  });

  test("a change set, a file or a photo still carries files of up to the largest one", async () => {
    const content = "line of text\n".repeat((2 * MIB) / 13);
    const r = await s.call(s.adminToken, "POST", "/v1/workspaces/big/changes", { baseCommit: null, ops: [{ op: "put", path: "big.txt", content, baseHash: null }] });
    expect([r.status, r.data.error]).toEqual([201, undefined]);
    const put = await s.call(s.adminToken, "PUT", "/v1/workspaces/big/files/other.txt", { content });
    expect(put.status).toBe(201);
  });

  test("big bodies wait for their turn, and past the queue the server says it is busy", async () => {
    const saved = { ...BIG_BODIES };
    BIG_BODIES.concurrency = 1;
    BIG_BODIES.queue = 0;
    const one = startTestServer();
    Object.assign(BIG_BODIES, saved);
    try {
      await one.call(one.adminToken, "POST", "/v1/workspaces", { slug: "w" });
      // The first one holds its turn while its body is still coming
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const enc = new TextEncoder();
      const slow = new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(enc.encode('{"baseCommit":null,"ops":[{"op":"put","path":"slow.txt","baseHash":null,"content":"'));
          await held;
          c.enqueue(enc.encode('slow"}]}'));
          c.close();
        },
      });
      const first = fetch(`${one.url}/v1/workspaces/w/changes`, { method: "POST", headers: { authorization: `Bearer ${one.adminToken}`, "content-type": "application/json" }, body: slow });
      await Bun.sleep(300);
      const second = await one.call(one.adminToken, "POST", "/v1/workspaces/w/changes", { baseCommit: null, ops: [{ op: "put", path: "b.txt", content: "x".repeat(2 * MIB), baseHash: null }] });
      expect([second.status, second.data.error?.code]).toEqual([503, "busy"]);
      // A small one doesn't wait for anyone
      const small = await one.call(one.adminToken, "POST", "/v1/workspaces/w/changes", { baseCommit: null, ops: [{ op: "put", path: "c.txt", content: "c", baseHash: null }] });
      expect(small.status).toBe(201);
      release();
      expect((await first).status).toBe(201);
    } finally {
      one.stop();
    }
  });
});

describe("a search answers with little, whatever the files hold (2026-11-28)", () => {
  // Each hit was its whole line: three one-line files of 19.5 MB made one search a 58.5 MB answer.
  let s: TestServer;
  beforeAll(async () => {
    s = startTestServer();
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "min" });
    const line = "x".repeat(3 * 1024 * 1024) + " needle " + "y".repeat(1024 * 1024);
    const ops = ["a.js", "b.js", "c.js"].map((path) => ({ op: "put", path, content: line, baseHash: null }));
    expect((await s.call(s.adminToken, "POST", "/v1/workspaces/min/changes", { baseCommit: null, ops: [...ops, { op: "put", path: "short.md", content: "a short needle here\n", baseHash: null }] })).status).toBe(201);
  });
  afterAll(() => s.stop());

  test("a hit shows its line around the match, and an answer stays small", async () => {
    const r = await s.call(s.adminToken, "GET", "/v1/workspaces/min/search?q=needle&limit=1000");
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.data).length).toBeLessThan(64 * 1024);
    const short = r.data.hits.find((h: any) => h.path === "short.md");
    expect(short.text).toBe("a short needle here");
    // A long line keeps its start (the match may be far in), cut and marked
    for (const h of r.data.hits.filter((h: any) => h.path !== "short.md")) expect(h.text.length).toBeLessThan(1000);
    const q = await s.call(s.adminToken, "GET", `/v1/workspaces/min/search?q=${"x".repeat(1001)}`);
    expect([q.status, q.data.error.code]).toEqual([400, "invalid_query"]);
  });

  test("the match shows with what is around it", () => {
    const text = "a".repeat(1000) + "Needle" + "b".repeat(1000);
    const shown = around(text, "needle");
    expect(shown).toBe(`…${"a".repeat(SEARCH_CONTEXT)}Needle${"b".repeat(SEARCH_CONTEXT)}…`);
    expect(around("short needle", "needle")).toBe("short needle");
  });
});

describe("a write that waited its turn is checked again when it comes (2026-11-28)", () => {
  // The router checks access when a write arrives; a write then waits for the workspace's queue, and before, nothing
  // was checked again: taken out of the workspace, or the workspace archived meanwhile, it went through.
  let s: TestServer;
  let ed: { token: string; id: number };
  beforeAll(async () => {
    s = startTestServer();
    ed = s.person("ed@example.org", "Ed");
    for (const slug of ["one", "two"]) {
      await s.call(s.adminToken, "POST", "/v1/workspaces", { slug });
      await s.call(s.adminToken, "PUT", `/v1/workspaces/${slug}/members/ed@example.org`, { role: "editor" });
    }
  });
  afterAll(() => s.stop());

  const held = async (slug: string, meanwhile: () => Promise<unknown>) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holding = s.ctx.queue.run(slug, () => gate);
    const write = s.call(ed.token, "PUT", `/v1/workspaces/${slug}/files/late.md`, { content: "late\n" });
    await Bun.sleep(100);
    await meanwhile();
    release();
    await holding;
    return write;
  };

  test("taken out meanwhile: the write is refused as if the workspace weren't there", async () => {
    const r = await held("one", () => s.call(s.adminToken, "DELETE", "/v1/workspaces/one/members/ed@example.org"));
    expect(r.status).toBe(404);
    expect(await s.ctx.repos.head("one")).toBeNull();
  });

  test("archived meanwhile: the write is refused", async () => {
    const r = await held("two", () => s.call(s.adminToken, "PUT", "/v1/admin/workspaces/two/archived"));
    expect([r.status, r.data.error.code]).toEqual([409, "archived"]);
    expect(await s.ctx.repos.head("two")).toBeNull();
  });
});

describe("what browsers may do with the API", () => {
  let s: TestServer;
  beforeAll(async () => {
    s = startTestServer();
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "team" });
    await s.call(s.adminToken, "POST", "/v1/workspaces/team/changes", {
      baseCommit: null,
      ops: [{ op: "put", path: "page.html", content: "<script>alert(document.cookie)</script>", baseHash: null }],
    });
  });
  afterAll(() => s.stop());

  test("another site can't post a body: a form sends text/plain, and that is refused before anything happens", async () => {
    const forged = await fetch(`${s.url}/v1/session`, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ email: "admin@example.org", password: "x".repeat(20) }),
    });
    expect(forged.status).toBe(415);
    expect(forged.headers.get("set-cookie")).toBeNull();
    const reset = await fetch(`${s.url}/v1/password-reset`, { method: "POST", body: JSON.stringify({ email: "admin@example.org" }) });
    expect(reset.status).toBe(415);
  });

  test("a file's bytes come with headers that keep a browser from running them", async () => {
    const r = await s.call(s.adminToken, "GET", "/v1/workspaces/team/files/page.html");
    expect(r.status).toBe(200);
    expect(r.res.headers.get("content-type")).toStartWith("text/plain");
    expect(r.res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.res.headers.get("content-security-policy")).toContain("sandbox");
    expect(r.res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    const err = await fetch(`${s.url}/v1/workspaces/team/files/page.html`);
    expect(err.status).toBe(401);
    expect(err.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("no one can write into the folder where each synced copy keeps its state, nor into Git's, by any of their names", async () => {
    // As Windows or macOS read them: a trailing dot or space, a stream after a colon, the short name, an invisible
    // character HFS+ skips.
    const aliases = [".fontego./state.json", ".fontego /state.json", "FONTEG~1/state.json", ".fontego::$INDEX_ALLOCATION/lock", ".fonte\u200cgo/state.json"];
    for (const path of [".fontego/state.json", "team/.fontego/ignore", ".FONTEGO/lock", ...aliases, "GIT~1/hooks/post-checkout", ".git./config"]) {
      const r = await s.call(s.adminToken, "POST", "/v1/workspaces/team/changes", {
        baseCommit: null,
        ops: [{ op: "put", path, content: '{"url":"https://elsewhere.example"}', baseHash: null }],
      });
      expect([path, r.status, r.data.error?.code]).toEqual([path, 400, "reserved_path"]);
    }
  });

  test("nothing is for search engines", async () => {
    const robots = await fetch(`${s.url}/robots.txt`);
    expect(await robots.text()).toContain("Disallow: /");
    expect((await fetch(`${s.url}/`)).headers.get("x-robots-tag")).toContain("noindex");
    expect((await fetch(`${s.url}/v1/health`)).headers.get("x-robots-tag")).toContain("noindex");
  });
});

describe("Git imports through the API reach only the public internet", () => {
  test("private, loopback, link-local, VPN and Docker addresses are inside; the rest is the internet", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.18.0.5", "192.168.1.10", "100.101.102.103", "169.254.169.254", "0.0.0.0", "224.0.0.1", "255.255.255.255"]) {
      expect([ip, isPrivateAddress(ip)]).toEqual([ip, true]);
    }
    for (const ip of ["::1", "::", "fd7a:115c:a1e0::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "64:ff9b::a00:1", "ff02::1", "not an ip"]) {
      expect([ip, isPrivateAddress(ip)]).toEqual([ip, true]);
    }
    // IPv4 inside IPv6 is judged as itself, and outside global unicast nothing is the internet
    for (const ip of ["::127.0.0.1", "::ffff:0:7f00:1", "64:ff9b:1::a00:1", "2002:7f00:1::", "2002:a00:1::1", "2001::1", "2001:2::1", "fec0::1", "2001:db8::1", "3fff::1", "100::1"]) {
      expect([ip, isPrivateAddress(ip)]).toEqual([ip, true]);
    }
    for (const ip of ["140.82.121.4", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:140.82.121.4", "2002:8c52:7904::1", "64:ff9b::8c52:7904", "2a00:1450:4001::200e"]) {
      expect([ip, isPrivateAddress(ip)]).toEqual([ip, false]);
    }
  });

  test("a host is checked by every address it resolves to, and pinned to them so DNS can't change its mind", async () => {
    const dns = (answers: Record<string, string[]>) => async (h: string) => answers[h] ?? [];
    expect(await publicHost("https://git.example.org/team/notes.git", dns({ "git.example.org": ["140.82.121.4", "2606:4700::1"] }))).toEqual([
      "git.example.org:443:140.82.121.4,[2606:4700::1]",
    ]);
    expect(await publicHost("http://git.example.org:8080/x.git", dns({ "git.example.org": ["140.82.121.4"] }))).toEqual(["git.example.org:8080:140.82.121.4"]);
    // One private answer among public ones is enough to refuse: git might pick it.
    const mixed = publicHost("https://rebind.example.org/x.git", dns({ "rebind.example.org": ["140.82.121.4", "10.0.0.7"] }));
    await expect(mixed).rejects.toMatchObject({ status: 422, code: "private_address" });
    await expect(publicHost("https://nowhere.example.org/x.git", dns({}))).rejects.toMatchObject({ status: 422, code: "unknown_host" });
  });

  let s: TestServer;
  let open: TestServer;
  beforeAll(() => {
    s = startTestServer();
    open = startTestServer({ env: { FONTEGO_IMPORT_PRIVATE_NETWORKS: "true" } });
  });
  afterAll(() => {
    s.stop();
    open.stop();
  });

  test("a server admin can't point the server at what sits next to it", async () => {
    for (const git of ["http://127.0.0.1:5432/x.git", "http://localhost:8069/x.git", "http://169.254.169.254/latest/x.git", "https://[::1]/x.git"]) {
      const r = await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "inside", git });
      expect([git, r.status, r.data.error.code]).toEqual([git, 422, "private_address"]);
    }
    expect(s.ctx.workspaces.find("inside")).toBeNull();
  });

  test("nor by writing the URL so that git reads another host than the check (2026-11-28)", async () => {
    // In http://8.8.8.8\@127.0.0.1/ URL read the public host and git's curl the loopback one, which the pin doesn't cover
    let hits = 0;
    const inside = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (hits++, new Response("internal-only answer")) });
    try {
      for (const git of [`http://8.8.8.8\\@127.0.0.1:${inside.port}/x`, `http://8.8.8.8 @127.0.0.1:${inside.port}/x`, `http://140.82.121.4\t@127.0.0.1:${inside.port}/x`]) {
        const r = await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "inside", git });
        // (a control character is already refused as a line: invalid_body)
        expect([JSON.stringify(git), r.status, ["invalid_url", "invalid_body"].includes(r.data.error.code)]).toEqual([JSON.stringify(git), 400, true]);
      }
      expect(hits).toBe(0);
      // What git gets is the URL as it was checked: a user name can't hide another host
      expect(canonicalGitUrl("http://a@b@140.82.121.4/x.git")).toBe("http://a%40b@140.82.121.4/x.git");
    } finally {
      inside.stop(true);
    }
  });

  test("git asked from outside gets nothing of the server's proxy, home folder or SSH agent", async () => {
    const saved = { ALL_PROXY: process.env.ALL_PROXY, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK };
    process.env.ALL_PROXY = "http://127.0.0.1:9";
    process.env.SSH_AUTH_SOCK = "/tmp/agent.sock";
    try {
      // Only whether each is there, never the environment itself in a failure's message
      const has = async (isolated: boolean) => {
        const env = new TextDecoder().decode((await git(["-c", "alias.showenv=!env", "showenv"], { isolated })).stdout).split("\n");
        return { proxy: env.includes("ALL_PROXY=http://127.0.0.1:9"), agent: env.includes("SSH_AUTH_SOCK=/tmp/agent.sock"), emptyHome: env.includes("HOME=/nonexistent") };
      };
      expect(await has(true)).toEqual({ proxy: false, agent: false, emptyHome: true });
      // fontego-server on the machine itself keeps them (an ssh:// import with the machine's keys)
      expect(await has(false)).toEqual({ proxy: true, agent: true, emptyHome: false });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("an instance whose config allows private networks tries them", async () => {
    const r = await open.call(open.adminToken, "POST", "/v1/workspaces", { slug: "inside", git: "http://127.0.0.1:1/x.git" });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.data.error.code).not.toBe("private_address");
    expect(open.ctx.workspaces.find("inside")).toBeNull();
  });
});
