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

  test("no SMTP host means no SMTP", () => {
    expect(loadConfig({}).smtp).toBeNull();
  });

  test("SMTP from the environment: port 587 by default, TLS from the start on 465, a sender required", () => {
    expect(loadConfig({ FONTEGO_SMTP_HOST: "smtp.example.org", FONTEGO_SMTP_FROM: "a@example.org" }).smtp).toEqual({
      host: "smtp.example.org",
      port: 587,
      secure: false,
      user: undefined,
      password: undefined,
      from: "a@example.org",
    });
    expect(loadConfig({ FONTEGO_SMTP_HOST: "smtp.example.org", FONTEGO_SMTP_PORT: "465", FONTEGO_SMTP_FROM: "a@example.org" }).smtp?.secure).toBe(true);
    expect(() => loadConfig({ FONTEGO_SMTP_HOST: "smtp.example.org" })).toThrow("FONTEGO_SMTP_FROM");
  });

  test("the SMTP password can come from a file (container secrets), and the [smtp] table of the config file", () => {
    const dir = tempDir("fontego-config-");
    writeFileSync(join(dir, "secret"), "from-a-file\n");
    writeFileSync(join(dir, "fontego.toml"), '[smtp]\nhost = "smtp.example.org"\nuser = "fontego"\nfrom = "Fontego <fontego@example.org>"\n');
    const c = loadConfig({ FONTEGO_CONFIG: join(dir, "fontego.toml"), FONTEGO_SMTP_PASSWORD_FILE: join(dir, "secret") });
    expect(c.smtp).toMatchObject({ host: "smtp.example.org", user: "fontego", password: "from-a-file", from: "Fontego <fontego@example.org>" });
    rmSync(dir, { recursive: true, force: true });
  });
});
