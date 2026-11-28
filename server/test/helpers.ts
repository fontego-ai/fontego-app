import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { buildContext, startServer } from "../src/server.ts";
import type { Context } from "../src/context.ts";
import type { SmtpSettings } from "../src/mail/settings.ts";
import type { OutgoingMail } from "../src/mail/transport.ts";

export interface TestServer {
  ctx: Context;
  url: string;
  adminToken: string;
  dir: string;
  /** Mail that went out, when the server was started with `mail: true` */
  sent: OutgoingMail[];
  stop(): void;
  /** Creates a person with a token */
  person(email: string, name?: string): { token: string; id: number };
  call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: any; res: Response }>;
}

export function tempDir(prefix = "fontego-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** SMTP settings pinned through the environment, as an install would. */
const smtpEnv = (s: SmtpSettings): Record<string, string> => ({
  FONTEGO_SMTP_HOST: s.host,
  FONTEGO_SMTP_PORT: String(s.port),
  FONTEGO_SMTP_SECURE: String(s.secure),
  FONTEGO_SMTP_FROM: s.from,
  ...(s.user ? { FONTEGO_SMTP_USER: s.user } : {}),
  ...(s.password ? { FONTEGO_SMTP_PASSWORD: s.password } : {}),
});

/**
 * `mail: true` gives the server an SMTP whose messages land in `sent` instead of going out; `smtp` sets real SMTP
 * settings (for a test SMTP server). Without either there is no SMTP, and mail waits in the outbox. `env` adds
 * FONTEGO_* variables, which pin settings.
 */
export function startTestServer(opts: { mail?: boolean; smtp?: SmtpSettings; env?: Record<string, string> } = {}): TestServer {
  const dir = tempDir();
  const smtp = opts.smtp ?? (opts.mail ? { host: "smtp.example.org", port: 587, secure: false, from: "Fontego <no-reply@example.org>" } : null);
  const config = loadConfig({ FONTEGO_DATA_DIR: dir, FONTEGO_PORT: "1", FONTEGO_HOST: "127.0.0.1", ...(smtp ? smtpEnv(smtp) : {}), ...opts.env });
  config.port = 0;
  const sent: OutgoingMail[] = [];
  const ctx = buildContext(config, opts.mail ? { transport: () => ({ send: async (m) => void sent.push(m), close() {} }) } : {});
  const server = startServer(ctx);
  const admin = ctx.users.create("admin@example.org", "Admin", true);
  const adminToken = ctx.tokens.create(admin.id, "test", "person").token;
  const url = `http://127.0.0.1:${server.port}`;
  return {
    ctx,
    url,
    adminToken,
    dir,
    sent,
    stop() {
      server.stop(true);
      ctx.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
    person(email, name = "") {
      const u = ctx.users.create(email, name);
      return { id: u.id, token: ctx.tokens.create(u.id, "test", "person").token };
    },
    async call(token, method, path, body) {
      const res = await fetch(url + path, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const type = res.headers.get("content-type") ?? "";
      const data = type.includes("json") ? await res.json() : await res.text();
      return { status: res.status, data, res };
    },
  };
}
