// The instance's settings: the server's config pins a value, else what an admin set applies at once, else the default.
// The SMTP password can be set, never read back.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { transportOptions } from "../src/mail/transport.ts";
import { startTestServer, type TestServer } from "./helpers.ts";

const SECRET = "a mail password nobody should see";

describe("settings an admin changes while the server runs", () => {
  let s: TestServer;
  let ana: { token: string };
  beforeAll(() => {
    // The password comes from the environment, as a container secret would; the rest is left to the admin.
    s = startTestServer({ env: { FONTEGO_SMTP_PASSWORD: SECRET, FONTEGO_SESSIONS_CLI_MAX_DAYS: "7" } });
    ana = s.person("ana@example.org", "Ana");
  });
  afterAll(() => s.stop());

  const get = async (key: string) => (await s.call(s.adminToken, "GET", `/v1/admin/settings/${key}`)).data;
  const set = (key: string, value: unknown) => s.call(s.adminToken, "PUT", `/v1/admin/settings/${key}`, { value });

  test("only server admins reach them", async () => {
    expect((await s.call(ana.token, "GET", "/v1/admin/settings")).status).toBe(403);
    expect((await s.call(ana.token, "PUT", "/v1/admin/settings/displayName", { value: "Mine" })).status).toBe(403);
  });

  test("each says where it comes from: the default, or the config, which pins it", async () => {
    const list = (await s.call(s.adminToken, "GET", "/v1/admin/settings")).data.settings;
    const byKey = Object.fromEntries(list.map((e: any) => [e.key, e]));
    expect(byKey.displayName).toMatchObject({ value: "Fontego", display: "Fontego", source: "default", pinned: false });
    expect(byKey["sessions.cli.maxDays"]).toMatchObject({ value: 7, source: "env", pinned: true, pinnedBy: "FONTEGO_SESSIONS_CLI_MAX_DAYS" });
    expect(byKey["smtp.host"]).toMatchObject({ value: null, display: "-", source: "default" });
    expect(byKey["smtp.secure"]).toMatchObject({ value: null, display: "auto (on for port 465)" });
  });

  test("the visible name changes at once, in the API and in the web app", async () => {
    const r = await set("displayName", "  Crumb & Co.  ");
    expect(r.data).toMatchObject({ value: "Crumb & Co.", source: "admin", updatedBy: "admin@example.org" });
    expect(((await fetch(`${s.url}/v1/instance`).then((x) => x.json())) as any).name).toBe("Crumb & Co.");
    const html = await fetch(`${s.url}/`).then((x) => x.text());
    expect(html).toContain("Crumb &#38; Co.");
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/settings/displayName")).data).toMatchObject({ value: "Fontego", source: "default" });
    expect(((await fetch(`${s.url}/v1/instance`).then((x) => x.json())) as any).name).toBe("Fontego");
  });

  test("a pinned value can't be changed here; the error says where it is set", async () => {
    const r = await set("sessions.cli.maxDays", 30);
    expect(r.status).toBe(409);
    expect(r.data.error).toMatchObject({ code: "pinned" });
    expect(r.data.error.message).toContain("FONTEGO_SESSIONS_CLI_MAX_DAYS");
  });

  test("values are checked against their type, and bad ones never echoed", async () => {
    expect((await set("smtp.port", "lots")).data.error).toMatchObject({ code: "invalid_value", message: "smtp.port: it needs a number." });
    expect((await set("smtp.port", 70000)).status).toBe(400);
    expect((await set("sessions.web.idleDays", 0)).status).toBe(400);
    expect((await set("smtp.from", "nobody")).status).toBe(400);
    expect((await set("smtp.secure", "maybe")).status).toBe(400);
    expect((await set("displayName", "   ")).status).toBe(400);
    expect((await set("nothing.here", "x")).status).toBe(404);
    // From the CLI every value comes as text.
    expect((await set("smtp.port", "2525")).data.value).toBe(2525);
    expect((await set("smtp.secure", "no")).data.value).toBe(false);
  });

  test("a password the config pins goes only to a server the config pins too: set by an admin, no mail goes out", async () => {
    // Joel, 2026-11-29: otherwise an admin (or whoever took an admin's session) could point smtp.host at their own
    // listener and have the password nobody may read sent there
    await set("smtp.host", "smtp.example.org");
    await set("smtp.from", "Crumb <no-reply@example.org>");
    const mail = (await s.call(s.adminToken, "GET", "/v1/admin/mail")).data;
    expect(mail.transport).toBe("none");
    expect(mail.problem).toContain("the config sets the SMTP password but not smtp.host and smtp.port");
    expect(mail.problem).toContain("FONTEGO_SMTP_HOST and FONTEGO_SMTP_PORT");
    expect((await s.call(s.adminToken, "POST", "/v1/admin/mail/test", { to: "ana@example.org" })).data.reason).toBe(mail.problem);
    expect(s.ctx.settings.mail.current()).toBeNull();
    expect(JSON.stringify(mail)).not.toContain(SECRET);
  });

  test("SMTP with the server and password from the environment, the sender from the admin settings; a host without a sender says so", async () => {
    const t = startTestServer({ env: { FONTEGO_SMTP_HOST: "smtp.example.org", FONTEGO_SMTP_PORT: "2525", FONTEGO_SMTP_PASSWORD: SECRET } });
    try {
      let mail = (await t.call(t.adminToken, "GET", "/v1/admin/mail")).data;
      expect(mail).toMatchObject({ transport: "none", problem: "an SMTP server is set but no sender: set smtp.from" });
      expect((await t.call(t.adminToken, "POST", "/v1/admin/mail/test", { to: "ana@example.org" })).data.reason).toBe("an SMTP server is set but no sender: set smtp.from");
      await t.call(t.adminToken, "PUT", "/v1/admin/settings/smtp.from", { value: "Crumb <no-reply@example.org>" });
      // Pinned, the server can't be moved: the password stays with it
      expect((await t.call(t.adminToken, "PUT", "/v1/admin/settings/smtp.host", { value: "elsewhere.example.org" })).status).toBe(409);
      mail = (await t.call(t.adminToken, "GET", "/v1/admin/mail")).data;
      expect(mail).toMatchObject({ transport: "smtp", host: "smtp.example.org", port: 2525, from: "Crumb <no-reply@example.org>", source: "the environment and the admin settings" });
      expect(mail.problem).toBeUndefined();
      expect(t.ctx.settings.mail.current()).toMatchObject({ host: "smtp.example.org", port: 2525, password: SECRET });
    } finally {
      t.stop();
    }
  });

  test("the SMTP password is set, never read back", async () => {
    const pinned = await get("smtp.password");
    expect(pinned).toMatchObject({ value: null, display: "(set)", secret: true, isSet: true, pinned: true });
    expect(JSON.stringify(await s.call(s.adminToken, "GET", "/v1/admin/settings").then((r) => r.data))).not.toContain(SECRET);
    expect((await set("smtp.password", "x")).status).toBe(409);
  });

  test("lowering the most a session lasts shortens open sessions; idle time applies at once", async () => {
    const { session } = s.ctx.sessions.openWeb(1, "Firefox on Linux");
    const ends = async () => new Date((await s.call(s.adminToken, "GET", "/v1/admin/sessions")).data.sessions.find((x: any) => x.id === session.id).expiresAt).getTime();
    const before = await ends();
    expect(Math.round((before - Date.now()) / 86_400_000)).toBe(30);
    await set("sessions.web.idleDays", 2);
    expect(Math.round(((await ends()) - Date.now()) / 86_400_000)).toBe(2);
    await set("sessions.web.idleDays", 60);
    await set("sessions.web.maxDays", 10);
    expect(Math.round(((await ends()) - Date.now()) / 86_400_000)).toBe(10);
    // Raising it again doesn't stretch a session past the 90 days it opened with.
    await set("sessions.web.maxDays", 365);
    await set("sessions.web.idleDays", 200);
    expect(Math.round(((await ends()) - Date.now()) / 86_400_000)).toBe(90);
    expect(((await fetch(`${s.url}/v1/instance`).then((x) => x.json())) as any).sessions.web).toEqual({ idleDays: 200, maxDays: 365 });
  });

  test("what an admin set survives a restart", async () => {
    const { Settings } = await import("../src/settings/settings.ts");
    const again = new Settings(s.ctx.db, s.ctx.config.pinned, s.ctx.users);
    expect(again.get("smtp.host")).toBe("smtp.example.org");
    expect(again.get("sessions.web.maxDays")).toBe(365);
  });
});

describe("a password set from the admin settings", () => {
  let s: TestServer;
  beforeAll(() => {
    s = startTestServer();
  });
  afterAll(() => s.stop());

  test("works, and shows as set without its value, in the answer, the list and the access log", async () => {
    const r = await s.call(s.adminToken, "PUT", "/v1/admin/settings/smtp.password", { value: ` ${SECRET} ` });
    expect(r.data).toMatchObject({ key: "smtp.password", value: null, display: "(set)", isSet: true, source: "admin" });
    expect(JSON.stringify(r.data)).not.toContain(SECRET);
    expect(s.ctx.settings.get("smtp.password")).toBe(` ${SECRET} `);
    const everything = JSON.stringify((await s.call(s.adminToken, "GET", "/v1/admin/settings")).data) + JSON.stringify((await s.call(s.adminToken, "GET", "/v1/admin/audit")).data);
    expect(everything).not.toContain(SECRET);
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/settings/smtp.password")).data).toMatchObject({ display: "(not set)", isSet: false });
  });

  test("the database that keeps it is readable only by the server's user", () => {
    for (const f of ["gate.db", "gate.db-wal", "gate.db-shm"]) expect(statSync(join(s.dir, f)).mode & 0o777).toBe(0o600);
  });
});

describe("the SMTP password goes only where it was meant to (2026-11-28)", () => {
  // Before, an admin (or a stolen admin session) could point smtp.host at their own listener, send the test mail, and
  // read the password no one may read back; and without STARTTLS it went in clear.
  let s: TestServer;
  beforeAll(() => {
    s = startTestServer();
  });
  afterAll(() => s.stop());
  const set = (key: string, value: unknown) => s.call(s.adminToken, "PUT", `/v1/admin/settings/${key}`, { value });
  const isSet = async () => (await s.call(s.adminToken, "GET", "/v1/admin/settings/smtp.password")).data.isSet;

  test("changing the server or its port from here forgets a password set here; the same value again doesn't", async () => {
    for (const [k, v] of [["smtp.host", "smtp.example.org"], ["smtp.user", "mailer"], ["smtp.password", "s3cret"]] as const) expect((await set(k, v)).status).toBe(200);
    expect(await isSet()).toBe(true);
    await set("smtp.host", "smtp.example.org");
    expect(await isSet()).toBe(true);
    await set("smtp.host", "listener.example.net");
    expect(await isSet()).toBe(false);
    expect(s.ctx.settings.mail.current()?.password).toBeUndefined();
    await set("smtp.password", "s3cret");
    await set("smtp.port", 2525);
    expect(await isSet()).toBe(false);
    await set("smtp.password", "s3cret");
    expect((await s.call(s.adminToken, "DELETE", "/v1/admin/settings/smtp.port")).status).toBe(200);
    expect(await isSet()).toBe(false);
  });

  test("a password goes only over TLS, except to this machine", () => {
    const opts = (host: string, more: Partial<{ secure: boolean; user: string }> = {}) =>
      transportOptions({ host, port: 587, secure: false, user: "mailer", password: "x", from: "a@example.org", ...more });
    expect(opts("smtp.example.org").requireTLS).toBe(true);
    expect(opts("smtp.example.org", { secure: true }).requireTLS).toBe(false); // TLS from the start
    expect(opts("smtp.example.org", { user: undefined }).requireTLS).toBe(false); // no password to send
    for (const local of ["127.0.0.1", "localhost", "::1"]) expect(opts(local).requireTLS).toBe(false);
  });
});
