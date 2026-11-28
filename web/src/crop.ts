// Which square of a photo is kept, as the person chooses it in Your account: plain numbers, no DOM, so the tests run
// them as they are. Everything is in pixels of the picture the browser drew, upright.

import { PHOTO_LIMITS } from "../../core/src/photo.ts";

/** A picture's size, in pixels, and the fewest of them the closest square may have (MIN_SIDE unless it says) */
export interface Size {
  width: number;
  height: number;
  least?: number;
}

/** The square kept: its top-left corner and its side, in pixels of the picture */
export interface Crop {
  x: number;
  y: number;
  side: number;
}

/** At most this much closer than the whole short side */
export const MAX_ZOOM = 8;
/**
 * Never a square of fewer pixels than this, half the side the server keeps, so what is kept is never blown up past 2×.
 * That is for a picture as small as it came; a copy shrunk to work on keeps the whole side (workingSize), so zooming
 * never blurs what the photo had.
 */
export const MIN_SIDE = PHOTO_LIMITS.side / 2;

const short = (p: Size) => Math.min(p.width, p.height);

/** How close the square can get: at most MAX_ZOOM, and never under its least pixels (1 for a picture that small) */
export const maxZoom = (p: Size) => Math.max(1, Math.min(MAX_ZOOM, short(p) / (p.least ?? MIN_SIDE)));

/** How close a square is: 1 is the whole short side */
export const zoomOf = (p: Size, c: Crop) => short(p) / c.side;

/** The square to start from: the whole short side, in the middle, as the server cuts a picture that isn't square */
export function middle(p: Size): Crop {
  const side = short(p);
  return { x: (p.width - side) / 2, y: (p.height - side) / 2, side };
}

/** A square brought within its limits: no larger than the short side, no closer than maxZoom, never past an edge */
export function fit(p: Size, c: Crop): Crop {
  const side = Math.min(short(p), Math.max(short(p) / maxZoom(p), c.side));
  return { side, x: Math.min(p.width - side, Math.max(0, c.x)), y: Math.min(p.height - side, Math.max(0, c.y)) };
}

/**
 * The square at another zoom, keeping still the point of the picture under (fx, fy) of the square (0 to 1 each way:
 * the middle by default, under the pointer for the wheel, between the fingers for a pinch).
 */
export function zoomTo(p: Size, c: Crop, zoom: number, fx = 0.5, fy = 0.5): Crop {
  const side = short(p) / Math.min(maxZoom(p), Math.max(1, zoom));
  return fit(p, { side, x: c.x + fx * (c.side - side), y: c.y + fy * (c.side - side) });
}

/** The picture moved by (fx, fy) of the square, as when it is dragged: the square goes the other way */
export const moveBy = (p: Size, c: Crop, fx: number, fy: number): Crop => fit(p, { side: c.side, x: c.x - fx * c.side, y: c.y - fy * c.side });

/**
 * The copy of a picture to work on: its short side at most PHOTO_LIMITS.side × MAX_ZOOM pixels, so the closest square
 * still has the pixels the server keeps, and its long side at most twice that (8 MP: a phone's memory, and Safari's
 * largest canvas, take it). Never enlarged. A copy that was shrunk can't come closer than PHOTO_LIMITS.side of its
 * pixels: a panorama, shrunk by its long side, zooms less instead of keeping a blurred square.
 */
export function workingSize(p: Size): Size & { least: number } {
  const most = PHOTO_LIMITS.side * MAX_ZOOM;
  const scale = Math.min(1, most / short(p), (2 * most) / Math.max(p.width, p.height));
  if (scale === 1) return { width: p.width, height: p.height, least: MIN_SIDE };
  return { width: Math.max(1, Math.round(p.width * scale)), height: Math.max(1, Math.round(p.height * scale)), least: PHOTO_LIMITS.side };
}
