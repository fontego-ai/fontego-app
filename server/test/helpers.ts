import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { buildContext, startServer } from "../src/server.ts";
import type { AppContext } from "../src/api.ts";

export interface TestServer {
  ctx: AppContext;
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
  const admin = ctx.store.createUser("admin@example.org", "Admin", true);
  const adminToken = ctx.store.createToken(admin.id, "test", "person").token;
  const url = `http://127.0.0.1:${server.port}`;
  return {
    ctx,
    url,
    adminToken,
    dir,
    stop() {
      server.stop(true);
      ctx.store.close();
      rmSync(dir, { recursive: true, force: true });
    },
    person(email, name = "") {
      const u = ctx.store.createUser(email, name);
      return { id: u.id, token: ctx.store.createToken(u.id, "test", "person").token };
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
