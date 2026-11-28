// What compose.yaml promises an install, read from the file itself (Docker isn't needed: scripts/try-docker.sh runs
// it for real). Two installs on one machine are two Compose projects only if neither fixes the project's name, and
// each builds its own image only if the image's name carries the project's.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const compose = Bun.YAML.parse(await Bun.file(join(import.meta.dir, "../../compose.yaml")).text()) as {
  name?: string;
  services: { server: { image?: string; ports: string[]; environment: Record<string, string> } };
};
const server = compose.services.server;

describe("compose.yaml", () => {
  test("is named after its folder, as any Compose project, so a second install elsewhere is another project", () => {
    expect(compose.name).toBeUndefined();
  });

  test("names its image after the project, so building a second install never replaces the first one's image", () => {
    expect(server.image).toBe("fontego-server:${COMPOSE_PROJECT_NAME}");
  });

  test("tells the server where it publishes its port, the same value it publishes it with (doctor compares them)", () => {
    expect(server.ports).toEqual(["${FONTEGO_BIND:-127.0.0.1:8740}:${FONTEGO_PORT:-8740}"]);
    expect(server.environment.FONTEGO_BIND).toBe("${FONTEGO_BIND:-127.0.0.1:8740}");
  });
});
