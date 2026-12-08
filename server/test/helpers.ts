import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { buildContext, startServer } from "../src/server.ts";
import type { Context } from "../src/context.ts";
import type { SmtpSettings } from "../src/mail/settings.ts";
import type { OutgoingMail } from "../src/mail/transport.ts";
import type { DocumentFetcher } from "../src/oauth/fetch-client.ts";

export interface TestServer {
  ctx: Context;
  url: string;
  /**
   * The server admin's credential: the access token of a CLI session (it lasts an hour), since a token never acts as
   * a server admin. Real tokens come from `token()`.
   */
  adminToken: string;
  dir: string;
  /** Mail that went out, when the server was started with `mail: true` */
  sent: OutgoingMail[];
  stop(): void;
  /** Stops the server and starts it again on the same data folder, as after a crash: ctx and url change */
  restart(): void;
  /** Creates a person, signed in with a CLI session (`token` is its access token) */
  person(email: string, name?: string): { token: string; id: number };
  /** A real token of someone, as `POST /me/tokens` makes it: by default every workspace of theirs, reading and writing */
  token(userId: number, opts?: { workspaces?: "all" | string[]; access?: "read" | "write"; days?: number; name?: string }): string;
  call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: any; res: Response }>;
}

export function tempDir(prefix = "fontego-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Someone signed in from a CLI, as `fontego login` leaves them: the access token of a new session. */
export const signedIn = (ctx: Context, userId: number, machine = "test-machine") => ctx.sessions.openCli(userId, machine).tokens.accessToken;

/**
 * A browser signed in as someone, as `fontego open` does it: a one-time code asked with their (CLI session's)
 * credential, swapped for the browser's cookie. A token can't do this: it never opens the web app.
 */
export async function browserSession(url: string, credential: string, userAgent = "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0") {
  const code = await callApi(url, credential, "POST", "/v1/session/code");
  if (code.status !== 201) throw new Error(`no one-time code: ${code.status} ${JSON.stringify(code.data)}`);
  const res = await fetch(`${url}/v1/session`, { method: "POST", headers: { "content-type": "application/json", "user-agent": userAgent }, body: JSON.stringify({ code: code.data.code }) });
  return { res, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0]! };
}

/** A call to the API with a token, its answer parsed when it is JSON. */
export async function callApi(url: string, token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(url + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get("content-type") ?? "";
  const data = type.includes("json") ? await res.json() : await res.text();
  return { status: res.status, data: data as any, res };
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

const testConfig = (dir: string, env: Record<string, string> = {}) => {
  const config = loadConfig({ FONTEGO_DATA_DIR: dir, FONTEGO_PORT: "1", FONTEGO_HOST: "127.0.0.1", ...env });
  config.port = 0;
  return config;
};

/** A server on a data folder that is already there (a restored backup), on a free port. It adds nobody. */
export function serveDir(dir: string, env: Record<string, string> = {}) {
  const ctx = buildContext(testConfig(dir, env));
  const server = startServer(ctx);
  const url = `http://127.0.0.1:${server.port}`;
  return {
    ctx,
    url,
    stop() {
      ctx.live.close();
      ctx.tokenNotices.stop();
      ctx.upkeep.stop();
      ctx.removals.stop();
      server.stop(true);
      ctx.db.close();
    },
    call: (token: string, method: string, path: string, body?: unknown) => callApi(url, token, method, path, body),
  };
}

/**
 * `mail: true` gives the server an SMTP whose messages land in `sent` instead of going out; `smtp` sets real SMTP
 * settings (for a test SMTP server). Without either there is no SMTP, and mail waits in the outbox. `env` adds
 * FONTEGO_* variables, which pin settings. `clientDocuments` reads apps' metadata documents instead of the internet.
 */
export function startTestServer(opts: { mail?: boolean; smtp?: SmtpSettings; env?: Record<string, string>; clientDocuments?: DocumentFetcher } = {}): TestServer {
  const dir = tempDir();
  const smtp = opts.smtp ?? (opts.mail ? { host: "smtp.example.org", port: 587, secure: false, from: "Fontego <no-reply@example.org>" } : null);
  const config = testConfig(dir, { ...(smtp ? smtpEnv(smtp) : {}), ...opts.env });
  const sent: OutgoingMail[] = [];
  const boot = () => {
    const ctx = buildContext(config, {
      ...(opts.mail ? { transport: () => ({ send: async (m: OutgoingMail) => void sent.push(m), close() {} }) } : {}),
      ...(opts.clientDocuments ? { clientDocuments: opts.clientDocuments } : {}),
    });
    return { ctx, server: startServer(ctx) };
  };
  let running = boot();
  const admin = running.ctx.users.create("admin@example.org", "Admin", true);
  const adminToken = signedIn(running.ctx, admin.id);
  const s: TestServer = {
    ctx: running.ctx,
    url: `http://127.0.0.1:${running.server.port}`,
    adminToken,
    dir,
    sent,
    stop() {
      running.ctx.live.close();
      running.ctx.tokenNotices.stop();
      running.ctx.upkeep.stop();
      running.ctx.removals.stop();
      running.server.stop(true);
      running.ctx.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
    restart() {
      running.ctx.live.close();
      running.ctx.tokenNotices.stop();
      running.ctx.upkeep.stop();
      running.ctx.removals.stop();
      running.server.stop(true);
      running.ctx.db.close();
      running = boot();
      s.ctx = running.ctx;
      s.url = `http://127.0.0.1:${running.server.port}`;
    },
    person(email, name = "") {
      const u = s.ctx.users.create(email, name);
      return { id: u.id, token: signedIn(s.ctx, u.id) };
    },
    token(userId, opts = {}) {
      const which = !opts.workspaces || opts.workspaces === "all" ? { all: true as const } : { workspaces: opts.workspaces };
      const body = { name: opts.name ?? "test", ...which, access: opts.access ?? "write", expiresInDays: opts.days };
      return s.ctx.tokens.issue(userId, body, userId).token;
    },
    call: (token, method, path, body) => callApi(s.url, token, method, path, body),
  };
  return s;
}

export interface Got {
  type: string;
  data: any;
}

/** An open event stream (SSE), its events as they come, and whether it ended. */
export async function openStream(url: string, token: string, path = "/v1/events", headers: Record<string, string> = {}) {
  const ac = new AbortController();
  const res = await fetch(url + path, { headers: { authorization: `Bearer ${token}`, ...headers }, signal: ac.signal });
  const got: Got[] = [];
  let pings = 0;
  let ended = false;
  if (res.ok) {
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (block.startsWith(":")) pings++;
            const type = /^event: (.*)$/m.exec(block)?.[1];
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (type && data) got.push({ type, data: JSON.parse(data) });
          }
        }
      } catch {
        // aborted
      }
      ended = true;
    })();
  } else ended = true;
  const wait = async (cond: () => boolean, what: string, ms = 3000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(got.map((g) => g.type))}`);
      await Bun.sleep(10);
    }
  };
  let seen = 0;
  return {
    res,
    got,
    pings: () => pings,
    ended: () => ended,
    /** The next event of this type after the ones already taken */
    async next(type: string, match: (d: any) => boolean = () => true): Promise<any> {
      let found: Got | undefined;
      await wait(() => {
        const i = got.findIndex((g, k) => k >= seen && g.type === type && match(g.data));
        if (i < 0) return false;
        found = got[i];
        seen = i + 1;
        return true;
      }, type);
      return found!.data;
    },
    waitEnded: () => wait(() => ended, "the stream to end"),
    close: () => ac.abort(),
  };
}

/** A zip file, as an archiver on Unix makes it: each entry with its Unix mode, deflated unless `stored`. */
export function makeZip(entries: Array<{ path: string; content: string | Uint8Array; mode?: number; stored?: boolean }>): Uint8Array {
  const { deflateRawSync } = require("node:zlib") as typeof import("node:zlib");
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = new TextEncoder().encode(e.path);
    const data = typeof e.content === "string" ? new TextEncoder().encode(e.content) : e.content;
    const body = e.stored ? data : new Uint8Array(deflateRawSync(data));
    const crc = Bun.hash.crc32(data);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x800, true);
    lv.setUint16(8, e.stored ? 0 : 8, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x800, true);
    cv.setUint16(10, e.stored ? 0 : 8, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(38, ((e.mode ?? 0o100644) << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    locals.push(local, body);
    centrals.push(central);
    offset += local.length + body.length;
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, end]));
}

/** A Git repository made with plain git, for imports: each commit writes (or, with null, deletes) files. */
export function makeGitRepo(dir: string, commits: Array<{ message: string; files: Record<string, string | null> }>, branch = "main") {
  const { mkdirSync, rmSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
  const { dirname } = require("node:path") as typeof import("node:path");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Bea", GIT_AUTHOR_EMAIL: "bea@example.org", GIT_COMMITTER_NAME: "Bea", GIT_COMMITTER_EMAIL: "bea@example.org" };
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir, env });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  mkdirSync(dir, { recursive: true });
  git("init", "-q", "-b", branch);
  for (const c of commits) {
    for (const [path, content] of Object.entries(c.files)) {
      if (content === null) rmSync(join(dir, path), { force: true });
      else {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
    }
    git("add", "-A", "-f", ".");
    git("commit", "-q", "--allow-empty", "-m", c.message);
  }
  return { head: git("rev-parse", "HEAD"), git };
}
