// The first run at start: with FONTEGO_INIT_ADMIN (and the other FONTEGO_INIT_* variables, or [init] in the config
// file), the server sets itself up as it starts, while its admin hasn't chosen a password, and prints the link in its
// log; for the platforms that install an app in one click and give no terminal. Also what the sign-in page and doctor
// say while nobody can sign in yet.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INIT_VARIABLES, loadConfig } from "../src/config.ts";
import type { Context } from "../src/context.ts";
import { runDoctor } from "../src/install/doctor.ts";
import { firstRunAtStart, firstRunText, LINK_SECONDS_AT_START, mailSetupLink } from "../src/install/init.ts";
import type { OutgoingMail } from "../src/mail/transport.ts";
import { buildContext, closeDataDir } from "../src/server.ts";
import { serveDir, tempDir } from "./helpers.ts";

const MAIN = join(import.meta.dir, "../src/main.ts");
const URL_ = "https://fontego.example.org";
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function folder() {
  const dir = tempDir("fontego-first-run-");
  dirs.push(dir);
  return dir;
}

/** The server's context on a data folder, as `serve` builds it before it listens; `sent` gets what it mails. */
function boot(dir: string, env: Record<string, string> = {}, opts: { mail?: boolean } = {}) {
  const sent: OutgoingMail[] = [];
  const mailEnv = opts.mail ? { FONTEGO_SMTP_HOST: "smtp.example.org", FONTEGO_SMTP_PORT: "587", FONTEGO_SMTP_FROM: "Fontego <no-reply@example.org>" } : {};
  const config = loadConfig({ FONTEGO_DATA_DIR: dir, FONTEGO_PUBLIC_URL: URL_, ...mailEnv, ...env });
  const ctx = buildContext(config, opts.mail ? { transport: () => ({ send: async (m: OutgoingMail) => void sent.push(m), close() {} }) } : {});
  return {
    ctx,
    sent,
    close() {
      ctx.live.close();
      ctx.tokenNotices.stop();
      ctx.db.close();
    },
  };
}

const tokenOf = (link: string) => link.slice(link.indexOf("#/link/") + "#/link/".length);
const minutesLeft = (iso: string) => Math.round((Date.parse(iso) - Date.now()) / 60_000);
const linkWorks = (ctx: Context, link: string) => {
  try {
    ctx.accounts.linkInfo(tokenOf(link));
    return true;
  } catch {
    return false;
  }
};

describe("the FONTEGO_INIT_* variables", () => {
  test("one for each key of [init] but the token, each over its key in the file; empty is unset", () => {
    const dir = folder();
    const cfg = join(dir, "fontego.toml");
    writeFileSync(cfg, '[init]\nadmin = "file@example.org"\ndisplayName = "From the file"\ntoken = true\n\n[init.workspace]\nslug = "start"\ntemplate = "demo"\nname = "Start"\n');
    const init = loadConfig({
      FONTEGO_CONFIG: cfg,
      FONTEGO_INIT_ADMIN: "ana@example.org",
      FONTEGO_INIT_DISPLAY_NAME: "",
      FONTEGO_INIT_WORKSPACE_NAME: "Notes",
      FONTEGO_INIT_WORKSPACE_TAGS: "team, notes",
      FONTEGO_INIT_WORKSPACE_HISTORY: "no",
    }).init;
    expect(init).toEqual({
      admin: "ana@example.org",
      displayName: "From the file",
      token: true,
      workspace: { slug: "start", template: "demo", name: "Notes", tags: "team, notes", history: false },
    });
    // Without a file, the variables alone describe the whole first run
    expect(loadConfig({ FONTEGO_INIT_ADMIN: " ana@example.org ", FONTEGO_INIT_WORKSPACE: "notes", FONTEGO_INIT_WORKSPACE_GIT: "https://example.org/a.git", FONTEGO_INIT_WORKSPACE_HISTORY: "TRUE" }).init).toEqual({
      admin: "ana@example.org",
      workspace: { slug: "notes", git: "https://example.org/a.git", history: true },
    });
    expect(loadConfig({}).init).toEqual({});
    expect(() => loadConfig({ FONTEGO_INIT_WORKSPACE_HISTORY: "maybe" })).toThrow("FONTEGO_INIT_WORKSPACE_HISTORY");
    // Every key the first run reads has its variable, and there is none for the token
    expect(INIT_VARIABLES.map((v) => v.env)).not.toContain("FONTEGO_INIT_TOKEN");
    expect(INIT_VARIABLES.length).toBe(14);
  });
});

describe("the first run at start", () => {
  test("does nothing without an admin named", async () => {
    const s = boot(folder());
    try {
      expect(await firstRunAtStart(s.ctx)).toEqual({ status: "off" });
      expect(s.ctx.users.count()).toBe(0);
    } finally {
      s.close();
    }
  });

  test("sets the server up, with a link for an hour; each start before the password gives a new one, and the old stops", async () => {
    const dir = folder();
    const env = { FONTEGO_INIT_ADMIN: "ana@example.org", FONTEGO_INIT_ADMIN_NAME: "Ana", FONTEGO_INIT_DISPLAY_NAME: "Crumb & Co.", FONTEGO_INIT_WORKSPACE: "notes", FONTEGO_INIT_WORKSPACE_TEMPLATE: "demo" };
    let s = boot(dir, env);
    let first: string;
    try {
      const r = await firstRunAtStart(s.ctx);
      if (r.status !== "ran") throw new Error(r.status);
      expect(r.report.admin).toMatchObject({ email: "ana@example.org", created: true, hasPassword: false });
      expect(r.report.workspace).toMatchObject({ slug: "notes", created: true, imported: { kind: "template" } });
      expect(r.report.displayName).toEqual({ value: "Crumb & Co.", from: "admin" });
      expect(r.report.token).toBeUndefined();
      first = r.report.setupLink!;
      expect(first).toStartWith(`${URL_}/#/link/`);
      expect(minutesLeft(r.report.expiresAt!)).toBe(LINK_SECONDS_AT_START / 60);
      expect(s.ctx.users.firstAdmin()).toBe("waiting");
      const said = firstRunText(r)!;
      expect(said).toContain(first);
      expect(said).toContain("stops working when the server starts again");
    } finally {
      s.close();
    }

    // Started again, still without a password: the same account and workspace, and a new link that replaces the first
    s = boot(dir, env);
    try {
      const r = await firstRunAtStart(s.ctx);
      if (r.status !== "ran") throw new Error(r.status);
      expect(r.report.admin.created).toBe(false);
      expect(r.report.workspace).toMatchObject({ slug: "notes", created: false });
      expect(r.report.setupLink).not.toBe(first);
      expect(linkWorks(s.ctx, first)).toBe(false);
      expect(linkWorks(s.ctx, r.report.setupLink!)).toBe(true);
      expect(s.ctx.users.count()).toBe(1);

      // The password chosen: nothing more, ever, even with the workspace gone
      await s.ctx.accounts.useLink(tokenOf(r.report.setupLink!), "a good long password");
    } finally {
      s.close();
    }
    s = boot(dir, env);
    try {
      const r = await firstRunAtStart(s.ctx);
      expect(r).toEqual({ status: "done", admin: "ana@example.org" });
      expect(firstRunText(r)).toContain("can go");
      expect(s.ctx.users.firstAdmin()).toBeNull();
      const doctor = await runDoctor(s.ctx.config);
      // The admin may come from the variable or from [init]: doctor names both
      expect(doctor.checks.find((c) => c.check === "first run")).toMatchObject({ status: "ok", detail: expect.stringContaining("admin in [init]") });
    } finally {
      s.close();
    }
  });

  test("never makes a token, even when [init] asks for one: the log isn't the place for it", async () => {
    const dir = folder();
    const cfg = join(dir, "fontego.toml");
    writeFileSync(cfg, '[init]\nadmin = "ana@example.org"\ntoken = true\n');
    const s = boot(dir, { FONTEGO_CONFIG: cfg });
    try {
      const r = await firstRunAtStart(s.ctx);
      if (r.status !== "ran") throw new Error(r.status);
      expect(r.report.token).toBeUndefined();
      expect(r.report.notes[0]).toContain("token in [init] was left aside");
      expect(s.ctx.tokens.list()).toHaveLength(0);
      expect(firstRunText(r)).not.toContain("fontego_");
    } finally {
      s.close();
    }
  });

  test("leaves a server set up otherwise alone, and says why", async () => {
    const dir = folder();
    let s = boot(dir);
    s.ctx.users.create("admin@example.org", "Admin", true);
    await s.ctx.accounts.useLink(tokenOf(s.ctx.accounts.manualLink("admin@example.org").link), "a good long password");
    s.ctx.users.create("bea@example.org", "Bea");
    s.close();

    s = boot(dir, { FONTEGO_INIT_ADMIN: "ana@example.org" });
    try {
      const r = await firstRunAtStart(s.ctx);
      expect(r).toMatchObject({ status: "skipped", reason: expect.stringContaining("in use"), hint: expect.stringContaining("admin users invite ana@example.org --admin") });
      expect(s.ctx.users.byEmail("ana@example.org")).toBeNull();
      const doctor = await runDoctor(s.ctx.config);
      expect(doctor.checks.find((c) => c.check === "first run")).toMatchObject({ status: "warn" });
    } finally {
      s.close();
    }
    s = boot(dir, { FONTEGO_INIT_ADMIN: "bea@example.org" });
    try {
      expect(await firstRunAtStart(s.ctx)).toMatchObject({ status: "skipped", reason: expect.stringContaining("isn't a server admin") });
    } finally {
      s.close();
    }
  });

  test("never touches a server in use, not even for an admin invited there who hasn't accepted", async () => {
    const dir = folder();
    let s = boot(dir);
    s.ctx.users.create("admin@example.org", "Admin", true);
    await s.ctx.accounts.useLink(tokenOf(s.ctx.accounts.manualLink("admin@example.org").link), "a good long password");
    s.ctx.users.create("cy@example.org", "Cy", true);
    const invitation = s.ctx.accounts.manualLink("cy@example.org").link;
    s.close();
    s = boot(dir, { FONTEGO_INIT_ADMIN: "cy@example.org" });
    try {
      const r = await firstRunAtStart(s.ctx);
      expect(r).toMatchObject({ status: "skipped", reason: expect.stringContaining("in use"), hint: expect.stringContaining("admin users resend cy@example.org") });
      // Cy's own link still works
      expect(linkWorks(s.ctx, invitation)).toBe(true);
      const doctor = await runDoctor(s.ctx.config);
      expect(doctor.checks.find((c) => c.check === "first run")).toMatchObject({ status: "warn" });
    } finally {
      s.close();
    }
  });

  test("a typo in the admin's address, before anyone chose a password, says how to start over", async () => {
    const dir = folder();
    let s = boot(dir, { FONTEGO_INIT_ADMIN: "ana@exmaple.org" });
    await firstRunAtStart(s.ctx);
    s.close();
    s = boot(dir, { FONTEGO_INIT_ADMIN: "ana@example.org" });
    try {
      const r = await firstRunAtStart(s.ctx);
      expect(r).toMatchObject({ status: "skipped", reason: expect.stringContaining("another address"), hint: expect.stringContaining("typo") });
      expect(s.ctx.users.count()).toBe(1);
    } finally {
      s.close();
    }
  });

  test("a plan that can't be done stops the server with the reason, before anything is made; the next start does it", async () => {
    const dir = folder();
    let s = boot(dir, { FONTEGO_INIT_ADMIN: "ana@example.org", FONTEGO_INIT_WORKSPACE: "notes", FONTEGO_INIT_WORKSPACE_TEMPLATE: "nothing-like-it" });
    try {
      const e = await firstRunAtStart(s.ctx).catch((e) => e);
      expect(e.message).toContain("The first run (FONTEGO_INIT_* and [init]) failed, so the server didn't start");
      expect(e.hint).toContain("the next start does it");
      expect(s.ctx.users.count()).toBe(0);
    } finally {
      s.close();
    }
    s = boot(dir, { FONTEGO_INIT_ADMIN: "ana@example.org", FONTEGO_INIT_WORKSPACE_NAME: "Notes" });
    try {
      const e = await firstRunAtStart(s.ctx).catch((e) => e);
      expect(e).toMatchObject({ code: "missing_slug", hint: expect.stringContaining("FONTEGO_INIT_WORKSPACE") });
    } finally {
      s.close();
    }
    s = boot(dir, { FONTEGO_INIT_ADMIN: "ana@example.org", FONTEGO_INIT_WORKSPACE: "notes", FONTEGO_INIT_WORKSPACE_TEMPLATE: "demo" });
    try {
      expect((await firstRunAtStart(s.ctx)).status).toBe("ran");
      expect(s.ctx.workspaces.get("notes")).toBeTruthy();
    } finally {
      s.close();
    }
  });

  test("with mail, the link goes to the admin too, never kept in the outbox; without, it stays only in the log", async () => {
    let s = boot(folder(), { FONTEGO_INIT_ADMIN: "ana@example.org" }, { mail: true });
    try {
      const r = await firstRunAtStart(s.ctx);
      if (r.status !== "ran") throw new Error(r.status);
      expect(await mailSetupLink(s.ctx, r.report, true)).toEqual({ status: "sent" });
      expect(s.sent).toHaveLength(1);
      expect(s.sent[0]!.to).toBe("ana@example.org");
      expect(s.sent[0]!.text).toContain(r.report.setupLink!);
      expect(s.sent[0]!.text).toContain("Each time the server starts before you choose it");
    } finally {
      s.close();
    }
    s = boot(folder(), { FONTEGO_INIT_ADMIN: "ana@example.org" });
    try {
      const r = await firstRunAtStart(s.ctx);
      if (r.status !== "ran") throw new Error(r.status);
      expect(await mailSetupLink(s.ctx, r.report, true)).toBeNull();
      expect(JSON.stringify(s.ctx.db.query("SELECT * FROM outbox").all())).not.toContain(tokenOf(r.report.setupLink!));
    } finally {
      s.close();
    }
  });
});

describe("while nobody can sign in yet", () => {
  test("the instance says why, for the sign-in page, and stops saying it once someone can", async () => {
    const dir = folder();
    const instance = async (url: string) => (await fetch(`${url}/v1/instance`).then((r) => r.json())) as { firstAdmin?: string };
    let s = serveDir(dir);
    try {
      expect((await instance(s.url)).firstAdmin).toBe("missing");
      const { link } = (() => {
        s.ctx.users.create("ana@example.org", "Ana", true);
        return s.ctx.accounts.manualLink("ana@example.org");
      })();
      expect((await instance(s.url)).firstAdmin).toBe("waiting");
      const r = await fetch(`${s.url}/v1/links/${tokenOf(link)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "a good long password" }) });
      expect(r.status).toBe(200);
      expect("firstAdmin" in (await instance(s.url))).toBe(false);
    } finally {
      s.stop();
    }
  });

  test("doctor says how to name the admin, and where their link is", async () => {
    const dir = folder();
    let s = boot(dir);
    try {
      const admin = (await runDoctor(s.ctx.config)).checks.find((c) => c.check === "admin")!;
      expect(admin).toMatchObject({ status: "fail" });
      expect(admin.hint).toContain("FONTEGO_INIT_ADMIN");
    } finally {
      s.close();
    }
    s = boot(dir, { FONTEGO_INIT_ADMIN: "ana@example.org" });
    try {
      expect((await runDoctor(s.ctx.config)).checks.find((c) => c.check === "admin")!.hint).toContain("makes ana@example.org its admin when it starts");
      await firstRunAtStart(s.ctx);
      const admin = (await runDoctor(s.ctx.config)).checks.find((c) => c.check === "admin")!;
      expect(admin).toMatchObject({ status: "warn" });
      expect(admin.hint).toContain("in its log");
    } finally {
      s.close();
    }
  });
});

describe("fontego-server serve", () => {
  /** A port nothing listens on now. */
  const freePort = () => {
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    return port;
  };

  /** Starts the server and reads its log until it listens (or ends); then stops it. */
  async function start(dir: string, env: Record<string, string>) {
    const proc = Bun.spawn([process.execPath, MAIN, "serve"], {
      env: { ...process.env, FONTEGO_DATA_DIR: dir, FONTEGO_PUBLIC_URL: URL_, FONTEGO_HOST: "127.0.0.1", FONTEGO_PORT: String(freePort()), ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    let out = "";
    const reader = proc.stdout.getReader();
    let pending: ReturnType<typeof reader.read> | null = null;
    // Until it listens, and then a moment more for what it says after
    let deadline = Date.now() + 20_000;
    let listening = false;
    while (Date.now() < deadline) {
      pending ??= reader.read();
      const chunk = await Promise.race([pending, Bun.sleep(200).then(() => null)]);
      if (!chunk) continue;
      pending = null;
      if (chunk.done) break;
      out += new TextDecoder().decode(chunk.value);
      if (!listening && out.includes("listening on")) {
        listening = true;
        deadline = Date.now() + 800;
      }
    }
    proc.kill();
    reader.releaseLock();
    const code = await proc.exited;
    return { out, err: await new Response(proc.stderr).text(), code };
  }

  test("closes a data folder others can enter, as an app platform mounts it, and says so in its log", async () => {
    const dir = join(folder(), "appdata");
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    const { out } = await start(dir, {});
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(out).toContain(`Data folder ${dir}: others could enter it (mode 777), now only the server's user can (700).`);
    expect(out.indexOf("Data folder")).toBeLessThan(out.indexOf("listening on"));
    // A closed one is left as it is, and so is one that isn't there
    expect(closeDataDir(dir)).toBeNull();
    expect(closeDataDir(join(dir, "nothing-here"))).toBeNull();
  });

  // root writes anywhere, so this needs another user (as CI and a developer run the tests)
  test.skipIf(process.getuid?.() === 0)("a data folder its user can't write stops it with what to do, not SQLite's \"unable to open\"", async () => {
    const dir = join(folder(), "theirs");
    mkdirSync(dir);
    chmodSync(dir, 0o500);
    try {
      const { err, code } = await start(dir, {});
      expect(code).not.toBe(0);
      expect(err).toContain(`can't write the data folder ${dir}`);
      expect(err).toContain("chown");
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  test("prints the link in its log before it listens, a new one each start, and nothing once the password is chosen", async () => {
    const dir = folder();
    const env = { FONTEGO_INIT_ADMIN: "ana@example.org", FONTEGO_INIT_WORKSPACE: "notes", FONTEGO_INIT_WORKSPACE_TEMPLATE: "demo" };
    const one = await start(dir, env);
    const link = one.out.match(/https:\/\/fontego\.example\.org\/#\/link\/[\w-]+/)?.[0];
    expect(link).toBeTruthy();
    expect(one.out.indexOf(link!)).toBeLessThan(one.out.indexOf("listening on"));
    expect(one.out).toContain("Workspace notes");
    const two = await start(dir, env);
    const again = two.out.match(/https:\/\/fontego\.example\.org\/#\/link\/[\w-]+/)?.[0];
    expect(again).toBeTruthy();
    expect(again).not.toBe(link);

    const s = boot(dir);
    try {
      await s.ctx.accounts.useLink(tokenOf(again!), "a good long password");
    } finally {
      s.close();
    }
    const three = await start(dir, env);
    expect(three.out).not.toContain("#/link/");
    expect(three.out).toContain("First run: done");
  }, 60_000);

  test("without an admin named, says how to name one; a first run that can't be done stops it", async () => {
    const quiet = await start(folder(), {});
    expect(quiet.out).toContain("No users yet. Name the admin with FONTEGO_INIT_ADMIN=EMAIL");
    const wrong = await start(folder(), { FONTEGO_INIT_ADMIN: "ana@example.org", FONTEGO_INIT_WORKSPACE: "notes", FONTEGO_INIT_WORKSPACE_TEMPLATE: "nothing-like-it" });
    expect(wrong.code).toBe(1);
    expect(wrong.out).not.toContain("listening on");
    expect(wrong.err).toContain("The first run (FONTEGO_INIT_* and [init]) failed, so the server didn't start");
  }, 60_000);
});
