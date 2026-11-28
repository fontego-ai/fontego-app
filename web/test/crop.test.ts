// The square a person keeps of their photo (web/src/crop.ts): where it starts, how it moves and zooms, and that it never
// leaves the picture nor gets closer than its limits. A plain test (bun test): only numbers, no page.

import { describe, expect, test } from "bun:test";
import { PHOTO_LIMITS } from "../../core/src/photo.ts";
import { fit, MAX_ZOOM, maxZoom, middle, MIN_SIDE, moveBy, workingSize, zoomOf, zoomTo, type Crop, type Size } from "../src/crop.ts";

const wide: Size = { width: 3000, height: 2000 };
const tall: Size = { width: 1000, height: 1600 };

/** Inside the picture, square, and no closer than allowed */
function within(p: Size, c: Crop) {
  expect(c.x).toBeGreaterThanOrEqual(0);
  expect(c.y).toBeGreaterThanOrEqual(0);
  expect(c.x + c.side).toBeLessThanOrEqual(p.width + 1e-9);
  expect(c.y + c.side).toBeLessThanOrEqual(p.height + 1e-9);
  expect(c.side).toBeLessThanOrEqual(Math.min(p.width, p.height));
  expect(zoomOf(p, c)).toBeLessThanOrEqual(maxZoom(p) + 1e-9);
}

describe("the square kept of a photo", () => {
  test("starts as the square in the middle, the whole short side, as the server cuts it", () => {
    expect(middle(wide)).toEqual({ x: 500, y: 0, side: 2000 });
    expect(middle(tall)).toEqual({ x: 0, y: 300, side: 1000 });
    expect(middle({ width: 400, height: 400 })).toEqual({ x: 0, y: 0, side: 400 });
    expect(zoomOf(wide, middle(wide))).toBe(1);
  });

  test("dragging moves the picture with the pointer, so the square goes the other way, and stops at the edges", () => {
    // The picture dragged a tenth of the frame to the right: the square goes 200 px to the left
    expect(moveBy(wide, middle(wide), 0.1, 0)).toEqual({ x: 300, y: 0, side: 2000 });
    // Far to the right, then far to the left: the square stops at the picture's left and right edges
    expect(moveBy(wide, middle(wide), 5, 0)).toEqual({ x: 0, y: 0, side: 2000 });
    expect(moveBy(wide, middle(wide), -5, 0)).toEqual({ x: 1000, y: 0, side: 2000 });
    // At the whole short side there is nowhere to go up or down
    expect(moveBy(wide, middle(wide), 0, 0.3)).toEqual(middle(wide));
    expect(moveBy(tall, middle(tall), 0, -1)).toEqual({ x: 0, y: 600, side: 1000 });
  });

  test("zooming keeps still the point it zooms around: the middle, or the pointer", () => {
    const twice = zoomTo(wide, middle(wide), 2);
    expect(twice).toEqual({ x: 1000, y: 500, side: 1000 });
    // Around the top-left corner of the square: that corner stays where it was
    expect(zoomTo(wide, middle(wide), 2, 0, 0)).toEqual({ x: 500, y: 0, side: 1000 });
    // Around a point a quarter in: the picture under it stays under it
    const c = zoomTo(wide, twice, 4, 0.25, 0.75);
    const before = { x: twice.x + 0.25 * twice.side, y: twice.y + 0.75 * twice.side };
    expect(c.x + 0.25 * c.side).toBeCloseTo(before.x, 9);
    expect(c.y + 0.75 * c.side).toBeCloseTo(before.y, 9);
    within(wide, c);
    // Back to 1 from anywhere: the whole short side, brought within the picture
    expect(zoomTo(wide, { x: 2600, y: 1600, side: 400 }, 1, 1, 1)).toEqual({ x: 1000, y: 0, side: 2000 });
  });

  test("never closer than eight times, nor than 128 pixels of the photo, nor farther than the whole short side", () => {
    expect(MIN_SIDE).toBe(PHOTO_LIMITS.side / 2);
    expect(maxZoom(wide)).toBe(MAX_ZOOM);
    expect(zoomTo(wide, middle(wide), 100).side).toBe(2000 / MAX_ZOOM);
    // A small picture can come only as close as 128 of its pixels; one that small, not at all
    expect(maxZoom({ width: 512, height: 300 })).toBe(300 / MIN_SIDE);
    expect(zoomTo({ width: 512, height: 300 }, middle({ width: 512, height: 300 }), 100).side).toBe(MIN_SIDE);
    expect(maxZoom({ width: 100, height: 60 })).toBe(1);
    expect(zoomTo({ width: 100, height: 60 }, middle({ width: 100, height: 60 }), 3)).toEqual({ x: 20, y: 0, side: 60 });
    expect(zoomTo(wide, middle(wide), 0.2)).toEqual(middle(wide));
    expect(fit(wide, { x: -50, y: 9000, side: 5000 })).toEqual({ x: 0, y: 0, side: 2000 });
  });

  test("whatever happens, it stays a square inside the picture", () => {
    const sizes: Size[] = [wide, tall, { width: 640, height: 480 }, { width: 6000, height: 100 }, { width: 7, height: 7 }];
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (const p of sizes) {
      let c = middle(p);
      for (let i = 0; i < 500; i++) {
        c = random() < 0.5 ? moveBy(p, c, random() * 2 - 1, random() * 2 - 1) : zoomTo(p, c, random() * 10, random(), random());
        within(p, c);
      }
    }
  });

  test("the copy worked on keeps the pixels the closest square needs, and no more; a shrunk one never zooms into blur", () => {
    const most = PHOTO_LIMITS.side * MAX_ZOOM;
    // A 48 MP phone photo: its short side comes down to what eight times closer still fills what the server keeps
    const phone = workingSize({ width: 8000, height: 6000 });
    expect(phone).toEqual({ width: Math.round((8000 * most) / 6000), height: most, least: PHOTO_LIMITS.side });
    expect(maxZoom(phone)).toBe(MAX_ZOOM);
    expect(zoomTo(phone, middle(phone), 100).side).toBe(PHOTO_LIMITS.side);
    // A panorama: its long side is what stops it, and then it comes only as close as the server's side of the copy
    const panorama = workingSize({ width: 12000, height: 3000 });
    expect(panorama).toEqual({ width: 2 * most, height: most / 2, least: PHOTO_LIMITS.side });
    expect(maxZoom(panorama)).toBe(4);
    expect(zoomTo(panorama, middle(panorama), 100).side).toBe(PHOTO_LIMITS.side);
    // A small one is never enlarged, and may come as close as MIN_SIDE: it has no more pixels to give
    expect(workingSize({ width: 640, height: 480 })).toEqual({ width: 640, height: 480, least: MIN_SIDE });
    expect(maxZoom(workingSize({ width: 640, height: 480 }))).toBe(480 / MIN_SIDE);
  });
});
