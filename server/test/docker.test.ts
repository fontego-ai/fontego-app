// What compose.yaml promises an install, read from the file itself (Docker isn't needed: scripts/try-docker.sh runs
// it for real). Two installs on one machine are two Compose projects only if neither fixes the project's name. An
// install pulls the published image of the server's minor line; building from a checkout (compose.build.yaml) names
// the image after the project, so a second install's build never replaces the first one's image.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

type Compose = {
  name?: string;
  services: {
    server: {
      image?: string;
      build?: { context: string; additional_contexts?: Record<string, string> };
      ports?: string[];
      environment?: Record<string, string>;
    };
  };
};
const read = async (file: string) =>
  Bun.YAML.parse(await Bun.file(join(import.meta.dir, "../..", file)).text()) as Compose;
const compose = await read("compose.yaml");
const build = await read("compose.build.yaml");
const server = compose.services.server;
const { version } = (await Bun.file(join(import.meta.dir, "../package.json")).json()) as { version: string };

describe("compose.yaml", () => {
  test("is named after its folder, as any Compose project, so a second install elsewhere is another project", () => {
    expect(compose.name).toBeUndefined();
  });

  test("pulls the published image of this version's minor line, which FONTEGO_VERSION pins to one version", () => {
    const minor = version.split(".").slice(0, 2).join(".");
    expect(server.image).toBe(`ghcr.io/fontego-ai/fontego-server:\${FONTEGO_VERSION:-${minor}}`);
    expect(server.build).toBeUndefined();
  });

  test("tells the server where it publishes its port, the same value it publishes it with (doctor compares them)", () => {
    expect(server.ports).toEqual(["${FONTEGO_BIND:-127.0.0.1:8740}:${FONTEGO_PORT:-8740}"]);
    expect(server.environment?.FONTEGO_BIND).toBe("${FONTEGO_BIND:-127.0.0.1:8740}");
  });

  test("passes the first run's admin and workspace through, empty when unset, so `up` alone sets a server up", () => {
    for (const name of ["FONTEGO_INIT_ADMIN", "FONTEGO_INIT_WORKSPACE", "FONTEGO_INIT_WORKSPACE_TEMPLATE"]) {
      expect(server.environment?.[name]).toBe(`\${${name}:-}`);
    }
  });
});

describe("compose.build.yaml", () => {
  test("builds from this checkout, with fontego-cli next to it for core", () => {
    expect(build.services.server.build).toEqual({ context: ".", additional_contexts: { "fontego-cli": "../fontego-cli" } });
  });

  test("names its image after the project, so building a second install never replaces the first one's image", () => {
    expect(build.services.server.image).toBe("fontego-server:${COMPOSE_PROJECT_NAME}");
  });

  test("changes nothing else, and doesn't name the project either", () => {
    expect(build.name).toBeUndefined();
    expect(Object.keys(build.services.server).sort()).toEqual(["build", "image"]);
  });
});
