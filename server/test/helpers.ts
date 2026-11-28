import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { buildContext, startServer } from "../src/server.ts";
import type { Context } from "../src/context.ts";

export interface TestServer {
  ctx: Context;
  url: string;
  adminToken: string;
  dir: string;
  stop(): void;
  /** Creates a person with a token */
  person(email: string, name?: string): { token: string; id: number };
  call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: any; res: Response }>;
}

export function tempDir(prefix = "fontego-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function startTestServer(): TestServer {
  const dir = tempDir();
  const config = loadConfig({ FONTEGO_DATA_DIR: dir, FONTEGO_PORT: "1", FONTEGO_HOST: "127.0.0.1" });
  config.port = 0;
  const ctx = buildContext(config);
  const server = startServer(ctx);
  const admin = ctx.users.create("admin@example.org", "Admin", true);
  const adminToken = ctx.tokens.create(admin.id, "test", "person").token;
  const url = `http://127.0.0.1:${server.port}`;
  return {
    ctx,
    url,
    adminToken,
    dir,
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
