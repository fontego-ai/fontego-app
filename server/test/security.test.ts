// What keeps the server standing and its answers inert when it faces the internet: password checks wait their turn,
// anonymous callers have a budget per address (the proxy's header when the config trusts one), other sites can't
// post a body to the API, file bytes never run in the browser, and nothing is for search engines.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AttemptLimiter } from "../src/accounts/limiter.ts";
import { ApiError } from "../src/errors.ts";
import { addressKey } from "../src/http/client-ip.ts";
import { ANONYMOUS_CALLS } from "../src/http/router.ts";
import { isPrivateAddress } from "../src/network.ts";
import { publicHost } from "../src/workspaces/git-source.ts";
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

  test("an instance whose config allows private networks tries them", async () => {
    const r = await open.call(open.adminToken, "POST", "/v1/workspaces", { slug: "inside", git: "http://127.0.0.1:1/x.git" });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.data.error.code).not.toBe("private_address");
    expect(open.ctx.workspaces.find("inside")).toBeNull();
  });
});
