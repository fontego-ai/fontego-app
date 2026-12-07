// Reading the settings: the public URL that links use, and the SMTP settings.

import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { tempDir } from "./helpers.ts";

describe("config", () => {
  test("links point somewhere a browser can open, also when listening on every interface", () => {
    expect(loadConfig({ FONTEGO_HOST: "127.0.0.1", FONTEGO_PORT: "8740" }).publicUrl).toBe("http://127.0.0.1:8740");
    expect(loadConfig({ FONTEGO_HOST: "0.0.0.0", FONTEGO_PORT: "8740" }).publicUrl).toBe("http://localhost:8740");
    expect(loadConfig({ FONTEGO_HOST: "0.0.0.0", FONTEGO_PUBLIC_URL: "https://fontego.example.org" }).publicUrl).toBe("https://fontego.example.org");
  });

  test("on a hosting platform that names the service's address (Render), that is the public URL unless one is set", () => {
    const render = { FONTEGO_HOST: "0.0.0.0", RENDER_EXTERNAL_URL: "https://fontego-x1y2.onrender.com" };
    expect(loadConfig(render).publicUrl).toBe("https://fontego-x1y2.onrender.com");
    expect(loadConfig({ ...render, FONTEGO_PUBLIC_URL: "https://fontego.example.org" }).publicUrl).toBe("https://fontego.example.org");
    const dir = tempDir();
    try {
      const file = join(dir, "fontego.toml");
      writeFileSync(file, 'publicUrl = "https://from-the-file.example.org"\n');
      expect(loadConfig({ ...render, FONTEGO_CONFIG: file }).publicUrl).toBe("https://from-the-file.example.org");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // An empty one is no address: the server's own
    expect(loadConfig({ FONTEGO_HOST: "0.0.0.0", FONTEGO_PORT: "8740", RENDER_EXTERNAL_URL: " " }).publicUrl).toBe("http://localhost:8740");
  });

  test("the public URL is the root of an address: a path, a query or a fragment stops the server, saying what to give", () => {
    expect(loadConfig({ FONTEGO_PUBLIC_URL: "https://fontego.example.org/" }).publicUrl).toBe("https://fontego.example.org/");
    expect(loadConfig({ FONTEGO_PUBLIC_URL: "https://fontego.example.org:8443" }).publicUrl).toBe("https://fontego.example.org:8443");
    for (const [url, says] of [
      ["https://example.org/fontego", "it has a path (/fontego)"],
      ["https://example.org/fontego/", "it has a path (/fontego/)"],
      ["https://fontego.example.org/?x=1", "it has a query"],
      ["https://fontego.example.org/#top", "it has a fragment"],
      ["https://user@fontego.example.org", "user name"],
      ["ftp://fontego.example.org", "https:// (or http://)"],
      ["fontego.example.org", "isn't a URL"],
    ]) {
      expect(() => loadConfig({ FONTEGO_PUBLIC_URL: url! })).toThrow(says!);
      expect(() => loadConfig({ FONTEGO_PUBLIC_URL: url! })).toThrow("give only the scheme, the host and maybe the port");
    }
    // ...and the same from the config file
    const dir = tempDir();
    try {
      const file = join(dir, "fontego.toml");
      writeFileSync(file, 'publicUrl = "https://example.org/fontego"\n');
      expect(() => loadConfig({ FONTEGO_CONFIG: file })).toThrow("Invalid FONTEGO_PUBLIC_URL (or publicUrl): it has a path (/fontego)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("nothing set pins nothing: admins manage every setting", () => {
    expect(loadConfig({}).pinned).toEqual({});
  });

  test("the environment pins settings, in their type; a bad value stops the server without showing it", () => {
    const { pinned } = loadConfig({ FONTEGO_SMTP_HOST: "smtp.example.org", FONTEGO_SMTP_PORT: "465", FONTEGO_SMTP_SECURE: "yes", FONTEGO_SESSIONS_CLI_MAX_DAYS: "7" });
    expect(pinned).toEqual({
      "smtp.host": { value: "smtp.example.org", from: "env", by: "FONTEGO_SMTP_HOST" },
      "smtp.port": { value: 465, from: "env", by: "FONTEGO_SMTP_PORT" },
      "smtp.secure": { value: true, from: "env", by: "FONTEGO_SMTP_SECURE" },
      "sessions.cli.maxDays": { value: 7, from: "env", by: "FONTEGO_SESSIONS_CLI_MAX_DAYS" },
    });
    expect(() => loadConfig({ FONTEGO_SMTP_PORT: "lots" })).toThrow("Invalid FONTEGO_SMTP_PORT: it needs a number.");
    expect(() => loadConfig({ FONTEGO_SESSIONS_WEB_IDLE_DAYS: "0" })).toThrow("FONTEGO_SESSIONS_WEB_IDLE_DAYS");
    expect(() => loadConfig({ FONTEGO_SMTP_FROM: "not an address" })).toThrow("FONTEGO_SMTP_FROM");
  });

  test("the config file pins them too, the environment wins over it, and the SMTP password can come from a file", () => {
    const dir = tempDir("fontego-config-");
    writeFileSync(join(dir, "secret"), "from-a-file\n");
    writeFileSync(
      join(dir, "fontego.toml"),
      'displayName = "Crumb & Co."\n[smtp]\nhost = "smtp.example.org"\nuser = "fontego"\nfrom = "Fontego <fontego@example.org>"\n[sessions.web]\nidleDays = 3\n',
    );
    const { pinned } = loadConfig({ FONTEGO_CONFIG: join(dir, "fontego.toml"), FONTEGO_SMTP_USER: "other", FONTEGO_SMTP_PASSWORD_FILE: join(dir, "secret") });
    expect(pinned).toMatchObject({
      displayName: { value: "Crumb & Co.", from: "file", by: "displayName" },
      "smtp.host": { value: "smtp.example.org", from: "file", by: "smtp.host" },
      "smtp.user": { value: "other", from: "env" },
      "smtp.password": { value: "from-a-file", from: "env", by: "FONTEGO_SMTP_PASSWORD_FILE" },
      "sessions.web.idleDays": { value: 3, from: "file", by: "sessions.web.idleDays" },
    });
    rmSync(dir, { recursive: true, force: true });
  });
});
