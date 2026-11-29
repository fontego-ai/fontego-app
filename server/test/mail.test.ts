// Mail really goes out through Nodemailer: a tiny SMTP server here receives it. When SMTP fails, or there is none,
// the message waits in the outbox instead of being lost.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { invitationMail } from "../src/mail/messages.ts";
import { startTestServer, type TestServer } from "./helpers.ts";

interface Session {
  buf: string;
  inData: boolean;
  lines: string[];
}

/** Just enough SMTP to accept messages: no TLS, no auth. */
function smtpServer() {
  const received: Array<{ from: string; to: string[]; data: string }> = [];
  let envelope = { from: "", to: [] as string[] };
  const server = Bun.listen<Session>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(sock) {
        sock.data = { buf: "", inData: false, lines: [] };
        sock.write("220 test ESMTP\r\n");
      },
      data(sock, chunk) {
        const st = sock.data;
        st.buf += chunk.toString();
        let i: number;
        while ((i = st.buf.indexOf("\r\n")) >= 0) {
          const line = st.buf.slice(0, i);
          st.buf = st.buf.slice(i + 2);
          if (st.inData) {
            if (line === ".") {
              st.inData = false;
              received.push({ ...envelope, data: st.lines.join("\n") });
              st.lines = [];
              sock.write("250 OK queued\r\n");
            } else st.lines.push(line.startsWith("..") ? line.slice(1) : line);
            continue;
          }
          const verb = line.slice(0, 4).toUpperCase();
          if (verb === "EHLO" || verb === "HELO") sock.write("250-test\r\n250 8BITMIME\r\n");
          else if (verb === "MAIL") {
            envelope = { from: line.slice(10).replace(/[<>]/g, "").trim(), to: [] };
            sock.write("250 OK\r\n");
          } else if (verb === "RCPT") {
            envelope.to.push(line.slice(8).replace(/[<>]/g, "").trim());
            sock.write("250 OK\r\n");
          } else if (verb === "DATA") {
            st.inData = true;
            sock.write("354 go ahead\r\n");
          } else if (verb === "QUIT") {
            sock.write("221 bye\r\n");
            sock.end();
          } else sock.write("250 OK\r\n");
        }
      },
    },
  });
  return { port: server.port, received, stop: () => server.stop(true) };
}

describe("SMTP through Nodemailer", () => {
  let smtp: ReturnType<typeof smtpServer>;
  let s: TestServer;
  beforeAll(() => {
    smtp = smtpServer();
    s = startTestServer({ smtp: { host: "127.0.0.1", port: smtp.port, secure: false, from: "Fontego <no-reply@example.org>" } });
  });
  afterAll(() => {
    s.stop();
    smtp.stop();
  });

  test("a test message reaches the SMTP server, from the configured sender", async () => {
    const r = await s.call(s.adminToken, "POST", "/v1/admin/mail/test", { to: "ana@example.org" });
    expect(r.data).toEqual({ status: "sent" });
    const m = smtp.received.at(-1)!;
    expect(m.from).toBe("no-reply@example.org");
    expect(m.to).toEqual(["ana@example.org"]);
    expect(m.data).toContain("Subject: Test message from Fontego");
    expect((await s.call(s.adminToken, "GET", "/v1/admin/mail")).data).toMatchObject({ transport: "smtp", host: "127.0.0.1", port: smtp.port, source: "the environment" });
    expect((await s.call(s.adminToken, "GET", "/v1/admin/mail/outbox")).data.messages).toEqual([]);
  });

  test("only server admins see or test the mail", async () => {
    const ana = s.person("ana@example.org");
    expect((await s.call(ana.token, "GET", "/v1/admin/mail")).status).toBe(403);
    expect((await s.call(ana.token, "POST", "/v1/admin/mail/test", { to: "ana@example.org" })).status).toBe(403);
  });
});

describe("when SMTP fails", () => {
  let s: TestServer;
  beforeAll(() => {
    // Nothing listens on port 9: the connection is refused at once.
    s = startTestServer({ smtp: { host: "127.0.0.1", port: 9, secure: false, from: "no-reply@example.org" } });
  });
  afterAll(() => s.stop());

  test("the message waits in the outbox, with the reason", async () => {
    const r = await s.call(s.adminToken, "POST", "/v1/admin/mail/test", { to: "bea@example.org" });
    expect(r.data.status).toBe("held");
    expect(r.data.reason).toContain("sending failed");
    const held = (await s.call(s.adminToken, "GET", "/v1/admin/mail/outbox")).data.messages;
    expect(held[0]).toMatchObject({ to: "bea@example.org", kind: "test" });
  });
});

describe("without SMTP", () => {
  let s: TestServer;
  beforeAll(() => {
    s = startTestServer();
  });
  afterAll(() => s.stop());

  test("nothing goes out: the server says so, and the test message waits", async () => {
    expect((await s.call(s.adminToken, "GET", "/v1/admin/mail")).data).toMatchObject({ transport: "none", host: null, source: "nothing is set" });
    const r = await s.call(s.adminToken, "POST", "/v1/admin/mail/test", { to: "admin@example.org" });
    expect(r.data).toEqual({ status: "held", reason: "no SMTP is configured" });
  });
});

describe("the invitation", () => {
  const m = invitationMail({ instance: "Acme", url: "https://files.acme.example/", to: "ana@example.org", link: "https://files.acme.example/#/link/x", inviter: "Joel", expiresAt: "2026-12-01T10:00:00.000Z" });

  test("says how to work from the computer: install the CLI, sign in to this instance, teach the agents", () => {
    expect(m.text).toContain("Joel invited you to Acme.");
    expect(m.text).toContain("npm i -g fontego");
    expect(m.text).toContain("fontego login https://files.acme.example\n");
    expect(m.text).toContain("fontego setup");
    // As the web app says it, for whoever has no npm
    expect(m.text).toContain("Without npm, on Linux or macOS: curl -fsSL https://fontego.ai/install.sh | sh");
  });

  test("and, always, how to work from an app: a custom connector with this instance's MCP address (2026-11-29)", () => {
    expect(m.text).toContain("From claude.ai, Claude Desktop or another app: add a custom connector with this address");
    expect(m.text).toContain("Plugins › Add › Add custom connector");
    expect(m.text).toContain("\n  https://files.acme.example/mcp\n");
    // Both ways after the password, which either one needs
    expect(m.text.indexOf(m.link!)).toBeLessThan(m.text.indexOf("From your computer"));
    expect(m.text.indexOf("From your computer")).toBeLessThan(m.text.indexOf("From claude.ai"));
  });
});
