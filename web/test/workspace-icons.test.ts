// The workspace icons keep to the brand's polygonal lines: one drawing for each of core's names, straight lines only,
// inside the 24 × 24 grid. A plain test (bun test), not a browser one: it only reads the drawings.

import { describe, expect, test } from "bun:test";
import { WORKSPACE_ICON_NAMES } from "../../core/src/icons.ts";
import { WORKSPACE_ICON_PATHS } from "../src/workspace-icons.ts";

describe("workspace icons", () => {
  test("a drawing for each name of core's list, and nothing else", () => {
    expect(Object.keys(WORKSPACE_ICON_PATHS).sort()).toEqual([...WORKSPACE_ICON_NAMES].sort());
  });

  test("straight lines only: moves, lines and closes, never a curve or an arc", () => {
    for (const [name, d] of Object.entries(WORKSPACE_ICON_PATHS)) {
      const commands = d.replace(/[-\d.\s,]/g, "");
      expect([name, commands.replace(/[MLHVZ]/gi, "")]).toEqual([name, ""]);
    }
  });

  test("inside the grid, with its margin: every point between 1 and 23", () => {
    for (const [name, d] of Object.entries(WORKSPACE_ICON_PATHS)) {
      // Only absolute M and L with x y pairs and Z are used, so every number pairs up as a point
      expect([name, /^[MLZ\d.\s-]+$/.test(d)]).toEqual([name, true]);
      const numbers = (d.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
      for (const n of numbers) expect([name, n >= 1 && n <= 23]).toEqual([name, true]);
    }
  });
});
