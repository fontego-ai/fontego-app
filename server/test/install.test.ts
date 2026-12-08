// Installing without questions: `fontego-server init` from options or from [init] in the config file, again without
// odd effects, and `fontego-server doctor` saying what production still needs.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { runDoctor } from "../src/install/doctor.ts";
import { startTestServer, tempDir } from "./helpers.ts";

const MAIN = join(import.meta.dir, "../src/main.ts");
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function server(env: Record<string, string> = {}) {
  const dir = tempDir("fontego-install-");
  dirs.push(dir);
  const run = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, MAIN, ...args], { env: { ...process.env, FONTEGO_DATA_DIR: dir, FONTEGO_PUBLIC_URL: "https://fontego.example.org", ...env } });
    const out = r.stdout.toString();
    return { code: r.exitCode, out, err: r.stderr.toString(), json: () => JSON.parse(out) };
  };
  return { dir, run };
}

describe("fontego-server init", () => {
  test("sets up the admin, the visible name and the first workspace from options, and running it again changes nothing", () => {
    const { run } = server();
    const first = run("init", "ana@example.org", "--admin-name", "Ana", "--display-name", "Crumb & Co.", "--workspace", "notes", "--template", "demo", "--token", "--json");
    expect(first.code).toBe(0);
    const r = first.json();
    expect(r.admin).toMatchObject({ email: "ana@example.org", created: true, hasPassword: false });
    expect(r.setupLink).toStartWith("https://fontego.example.org/#/link/");
    expect(r.token).toStartWith("fontego_");
    expect(r.displayName).toEqual({ value: "Crumb & Co.", from: "admin" });
    expect(r).toMatchObject({ storage: "disk", identity: "local", publicUrl: "https://fontego.example.org" });
    expect(r.workspace).toMatchObject({ slug: "notes", role: "admin", created: true, imported: { kind: "template", files: 11 } });

    const again = run("init", "ana@example.org", "--display-name", "Crumb & Co.", "--workspace", "notes", "--template", "demo", "--token", "--json").json();
    expect(again.admin.created).toBe(false);
    expect(again.token).toBeUndefined();
    expect(again.setupLink).toStartWith("https://"); // still no password: a new link
    expect(again.setupLink).not.toBe(r.setupLink);
    expect(again.workspace).toMatchObject({ slug: "notes", created: false, head: r.workspace.head });
    expect(again.notes.join(" ")).toContain("already exists");
    // It says so: the first link stopped working
    expect(again.notes).toContain("A new link to choose ana@example.org's password: the one printed before no longer works.");
    expect(run("init", "ana@example.org").out).toContain("Note: A new link to choose ana@example.org's password: the one printed before no longer works.");

    const other = run("init", "bea@example.org", "--json");
    expect(other.code).toBe(1);
    expect(other.json().error).toMatchObject({ code: "initialized", hint: expect.stringContaining("admin users invite") });
  });

  test("reads [init] from the config file; options win, and the config can pin the name", () => {
    const cfgDir = tempDir("fontego-install-cfg-");
    dirs.push(cfgDir);
    const cfg = join(cfgDir, "fontego.toml");
    writeFileSync(cfg, '[init]\nadmin = "ana@example.org"\ndisplayName = "From the file"\n\n[init.workspace]\nslug = "start"\ntemplate = "demo"\n');
    const { run } = server({ FONTEGO_CONFIG: cfg, FONTEGO_DISPLAY_NAME: "Pinned" });
    const r = run("init", "--json").json();
    expect(r.admin.email).toBe("ana@example.org");
    expect(r.workspace).toMatchObject({ slug: "start", created: true });
    expect(r.displayName).toEqual({ value: "Pinned", from: "env" });
    expect(r.notes.join(" ")).toContain("pinned by FONTEGO_DISPLAY_NAME");
    const empty = run("init", "--workspace", "blank", "--json").json();
    expect(empty.workspace).toMatchObject({ slug: "blank", created: true, imported: { kind: "empty", files: 0 } });

    writeFileSync(cfg, '[init]\nadmin = "ana@example.org"\nadminEmail = "typo"\n');
    const typo = run("init", "--json");
    expect(typo.code).toBe(1);
    expect(typo.json().error.message).toContain("adminEmail");
  });

  test("a running server sees at once what init set", async () => {
    const s = startTestServer();
    try {
      const r = Bun.spawnSync([process.execPath, MAIN, "init", "admin@example.org", "--display-name", "Set by init", "--json"], {
        env: { ...process.env, FONTEGO_DATA_DIR: s.dir },
      });
      expect(r.exitCode).toBe(0);
      const health = (await (await fetch(`${s.url}/v1/health`)).json()) as { name: string };
      expect(health.name).toBe("Set by init");
    } finally {
      s.stop();
    }
  });

  test("storage and identity are tables, so S3 and OIDC can bring their own keys; ones not built yet stop the server", () => {
    const cfgDir = tempDir("fontego-install-adapters-");
    dirs.push(cfgDir);
    const cfg = join(cfgDir, "fontego.toml");
    writeFileSync(cfg, '[storage]\ntype = "disk"\n[identity]\ntype = "local"\n');
    expect(loadConfig({ FONTEGO_CONFIG: cfg }).storage).toEqual({ type: "disk" });
    expect(() => loadConfig({ FONTEGO_STORAGE: "s3" })).toThrow('Storage "s3" is not available yet');
    expect(() => loadConfig({ FONTEGO_IDENTITY: "oidc" })).toThrow('Identity "oidc" is not available yet');
    expect(() => loadConfig({ FONTEGO_STORAGE: "floppy" })).toThrow('Unknown storage "floppy"');
  });
});

describe("fontego-server doctor", () => {
  test("says what works and what production still needs", async () => {
    const s = startTestServer();
    try {
      const config = { ...s.ctx.config, publicUrl: s.url };
      const status = async () => Object.fromEntries((await runDoctor(config)).checks.map((c) => [c.check, c.status]));
      expect(await status()).toEqual({
        git: "ok",
        "data folder": "ok",
        database: "ok",
        admin: "warn", // no password yet
        storage: "ok",
        repositories: "ok",
        templates: "ok",
        "public URL": "warn", // answers, but only on this machine
        HTTPS: "warn",
        mail: "warn",
        backups: "warn",
        listen: "ok",
      });

      // What to run, and the guide to schedule it and take it off the machine
      const undeclared = (await runDoctor(config)).checks.find((c) => c.check === "backups")!;
      expect(undeclared.hint).toContain("fontego-server backup ");
      expect(undeclared.hint).toContain("--stamp");
      expect(undeclared.hint).toContain("https://docs.fontego.ai/self-hosting/backups/");

      const stamp = join(s.dir, "last-backup");
      const withBackups = { ...config, backups: { stamp, maxAgeHours: 36 } };
      const backups = async () => (await runDoctor(withBackups)).checks.find((c) => c.check === "backups")!;
      expect((await backups()).status).toBe("fail"); // declared, never ran
      expect((await backups()).hint).toContain("https://docs.fontego.ai/self-hosting/backups/");
      writeFileSync(stamp, "");
      expect((await backups()).status).toBe("ok");
      const old = new Date(Date.now() - 48 * 3_600_000);
      utimesSync(stamp, old, old);
      expect((await backups()).detail).toContain("more than 36 h");

      chmodSync(s.dir, 0o755);
      const folder = (await runDoctor(config)).checks.find((c) => c.check === "data folder")!;
      expect(folder).toMatchObject({ status: "fail", hint: expect.stringContaining("chmod 700") });
      chmodSync(s.dir, 0o700);

      const away = await runDoctor({ ...config, port: Number(new URL(s.url).port), publicUrl: "http://fontego.invalid" }, { container: false });
      expect(away.ok).toBe(false);
      expect(Object.fromEntries(away.checks.map((c) => [c.check, c.status]))).toMatchObject({ "public URL": "fail", HTTPS: "fail" });
      // The test server listens on 127.0.0.1 only: that is where the proxy must lead
      expect(away.checks.find((c) => c.check === "public URL")!.hint).toBe(`Do DNS and the proxy point that address at http://127.0.0.1:${new URL(s.url).port}?`);
      const everywhere = await runDoctor({ ...config, host: "0.0.0.0", port: Number(new URL(s.url).port), publicUrl: "http://fontego.invalid" }, { container: false });
      expect(everywhere.checks.find((c) => c.check === "public URL")!.hint).toBe(`Do DNS and the proxy point that address at port ${new URL(s.url).port} of this machine?`);
    } finally {
      s.stop();
    }
  });

  /** A port of this machine where nothing listens */
  const closedPort = () => {
    const l = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = l.port;
    l.stop(true);
    return port;
  };

  test("in a container, a public URL on the machine's loopback is compared with where Docker publishes the port", async () => {
    const s = startTestServer();
    try {
      // As in Docker: the server answers on its own port inside, and the machine publishes another one
      const port = Number(new URL(s.url).port);
      const base = { ...s.ctx.config, host: "0.0.0.0", port, publicUrl: "http://127.0.0.1:18740" };
      const check = async (published: string | null, more: Partial<typeof base> = {}) =>
        (await runDoctor({ ...base, ...more, published }, { container: true })).checks.find((c) => c.check === "public URL")!;

      // The case of the recorded deploy: FONTEGO_BIND=127.0.0.1:18740, FONTEGO_PUBLIC_URL=http://127.0.0.1:18740
      const fine = await check("127.0.0.1:18740");
      expect(fine).toMatchObject({ status: "warn", hint: expect.stringContaining("FONTEGO_PUBLIC_URL") });
      expect(fine.detail).toBe(`http://127.0.0.1:18740 is only on this machine: Docker publishes the server there (FONTEGO_BIND), and inside the container it answers on port ${port}`);
      expect((await check("0.0.0.0:18740")).status).toBe("warn");
      expect((await check("[::1]:18740", { publicUrl: "http://localhost:18740" })).status).toBe("warn");
      expect((await runDoctor({ ...base, published: "127.0.0.1:18740" }, { container: true })).ok).toBe(true);

      // They don't agree: what to change, and where
      const apart = await check("127.0.0.1:8740");
      expect(apart).toMatchObject({ status: "fail", detail: "http://127.0.0.1:18740 is 127.0.0.1 port 18740 of the machine, but Docker publishes the server at 127.0.0.1:8740 (FONTEGO_BIND)" });
      expect(apart.hint).toContain("FONTEGO_BIND=127.0.0.1:18740, or FONTEGO_PUBLIC_URL=http://127.0.0.1:8740");
      expect((await check("192.168.1.5:18740")).status).toBe("fail");
      // Even when the public URL happens to be the port inside: the machine doesn't publish it there
      expect((await check("127.0.0.1:18740", { publicUrl: `http://localhost:${port}` })).status).toBe("fail");

      // Started without compose (docker run): it can't tell, and says how to check from the machine
      const unknown = await check(null);
      expect(unknown).toMatchObject({ status: "warn", hint: expect.stringContaining("curl http://127.0.0.1:18740/v1/health") });

      // The server itself doesn't answer
      const down = await check("127.0.0.1:18740", { port: closedPort() });
      expect(down).toMatchObject({ status: "fail", hint: expect.stringContaining("docker compose logs server") });

      // A public address that doesn't answer: where DNS and the proxy should lead, outside the container
      const outside = await check("127.0.0.1:18740", { publicUrl: "https://fontego.invalid" });
      expect(outside).toMatchObject({ status: "fail", hint: "Do DNS and the proxy point that address at 127.0.0.1:18740 on the machine that runs Docker (FONTEGO_BIND)?" });
    } finally {
      s.stop();
    }
  });

  test("outside a container, a public URL nothing answers at says whether the server is down or listens elsewhere", async () => {
    const s = startTestServer();
    try {
      const port = Number(new URL(s.url).port);
      const elsewhere = `http://127.0.0.1:${closedPort()}`;
      const check = async (more: Partial<typeof s.ctx.config>) =>
        (await runDoctor({ ...s.ctx.config, host: "127.0.0.1", port, publicUrl: elsewhere, published: null, ...more }, { container: false })).checks.find((c) => c.check === "public URL")!;
      const listens = await check({});
      expect(listens.status).toBe("fail");
      expect(listens.detail).toContain(`the server answers at http://127.0.0.1:${port}`);
      expect(listens.hint).toContain(`FONTEGO_PUBLIC_URL (or publicUrl) to http://127.0.0.1:${port}`);
      const down = await check({ port: closedPort() });
      expect(down).toMatchObject({ status: "fail", hint: "Is the server running (fontego-server serve)?" });
    } finally {
      s.stop();
    }
  });
});

describe("the config", () => {
  test("FONTEGO_BIND, as compose.yaml passes it, is where Docker publishes the port; doctor reads it", async () => {
    const { publishedAt } = await import("../src/install/doctor.ts");
    expect(loadConfig({ FONTEGO_BIND: " 127.0.0.1:18740 " }).published).toBe("127.0.0.1:18740");
    expect(loadConfig({}).published).toBeNull();
    expect(publishedAt("127.0.0.1:18740")).toEqual({ raw: "127.0.0.1:18740", host: "127.0.0.1", port: 18740 });
    expect(publishedAt("8740")).toEqual({ raw: "8740", host: "", port: 8740 });
    expect(publishedAt("[::1]:8740")).toEqual({ raw: "[::1]:8740", host: "[::1]", port: 8740 });
    for (const bad of ["", "nope", "127.0.0.1:99999", "127.0.0.1:"]) expect(publishedAt(bad)).toBeNull();
  });
});
