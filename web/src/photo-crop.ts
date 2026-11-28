// A photo chosen in Your account, before it is saved: read in the browser, shown in a frame where the person picks the
// square that is kept (dragging it, zooming with the slider, the wheel, two fingers or the keys), and drawn as the PNG
// the web uploads. The numbers live in crop.ts; this is the part with the page.

import { PHOTO_LIMITS } from "../../core/src/photo.ts";
import { fit, maxZoom, middle, moveBy, workingSize, zoomOf, zoomTo, type Crop, type Size } from "./crop.ts";
import { h } from "./dom.ts";

/** What the web uploads of a photo: the square chosen, at twice the side the server keeps */
export const UPLOAD_SIDE = PHOTO_LIMITS.side * 2;

export const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;

/**
 * A photo chosen and not saved yet: the picture, upright and shrunk to work on (crop.ts, workingSize), and its square.
 * `stop` ends it (release): its editor stops listening and drawing.
 */
export interface PickedPhoto {
  picture: HTMLCanvasElement;
  size: Size;
  crop: Crop;
  stop: AbortController;
}

/** A file read as a photo to choose a square of, starting with the one in the middle; or why it can't be a photo. */
export async function readPhoto(file: File): Promise<PickedPhoto | string> {
  if (file.size > PHOTO_LIMITS.maxBytes) return `That photo is ${mb(file.size)}; choose one of up to ${mb(PHOTO_LIMITS.maxBytes)}.`;
  let bitmap: ImageBitmap;
  try {
    // Turned upright by its EXIF, as the server would
    bitmap = await createImageBitmap(file);
  } catch {
    return "This browser can’t read that image. Choose a PNG, JPEG or WebP.";
  }
  try {
    if (bitmap.width * bitmap.height > PHOTO_LIMITS.maxPixels) return `That photo has more than ${PHOTO_LIMITS.maxPixels / 1_000_000} megapixels; choose a smaller one.`;
    // The decoded file is let go at once; what stays is a copy small enough to keep while the square is chosen
    const size = workingSize(bitmap);
    const picture = h("canvas", { width: size.width, height: size.height });
    const g = picture.getContext("2d")!;
    g.imageSmoothingQuality = "high";
    g.drawImage(bitmap, 0, 0, size.width, size.height);
    return { picture, size, crop: middle(size), stop: new AbortController() };
  } finally {
    bitmap.close();
  }
}

/** The square chosen, drawn on a canvas of `side` pixels: what the web uploads, at UPLOAD_SIDE */
export function drawSquare(photo: PickedPhoto, side = UPLOAD_SIDE): HTMLCanvasElement {
  const canvas = h("canvas", { width: side, height: side });
  const g = canvas.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  const { x, y, side: s } = photo.crop;
  g.drawImage(photo.picture, x, y, s, s, 0, 0, side, side);
  return canvas;
}

/** Lets go of a photo: its editor stops, and its pixels go at once rather than when the page is collected */
export function release(photo: PickedPhoto) {
  photo.stop.abort();
  photo.picture.width = 0;
  photo.picture.height = 0;
}

/** A canvas as the PNG's bytes, in base64, as PATCH /me takes a photo */
export async function base64Of(canvas: HTMLCanvasElement): Promise<string> {
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  if (!blob) throw new Error("the photo couldn't be drawn");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** Keys that move the picture, by a twentieth of the square (a quarter with Shift), as dragging it would */
const MOVES: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
/** How much closer each + makes it, and each − farther */
const KEY_ZOOM = 1.15;
/** How fast the wheel zooms: a notch of a mouse (100 pixels) is about a fifth closer */
const WHEEL_ZOOM = 0.002;

/**
 * The frame where the square of `photo` is chosen, and its zoom slider. The frame is the square kept, the photo moves
 * under it, and the circle over it is how it shows (app.css dims the corners). Everything changes `photo.crop` and draws
 * again in the next frame; it never goes past the picture's edges nor closer than crop.ts allows. Once the photo is
 * released it stops: no listener, observer or drawing is left. `ids.frame` is the frame's id, `ids.help` that of the
 * text that says how to use it.
 */
export function cropEditor(photo: PickedPhoto, ids: { frame: string; help: string }): HTMLElement {
  const { size } = photo;
  const { signal } = photo.stop;
  const canvas = h("canvas", {});
  const frame = h(
    "div",
    { id: ids.frame, class: "crop-frame", tabindex: 0, role: "group", "aria-label": "The square of your photo that is kept", "aria-describedby": ids.help },
    canvas,
  );
  const most = maxZoom(size);
  const zoom = h("input", { id: `${ids.frame}-zoom`, type: "range", min: 1, max: most, step: "any", disabled: most === 1 });

  let queued = false;
  const paint = () => {
    queued = false;
    if (signal.aborted) return;
    const px = Math.round(frame.clientWidth * devicePixelRatio);
    if (!px) return;
    if (canvas.width !== px) canvas.width = canvas.height = px;
    const g = canvas.getContext("2d")!;
    g.imageSmoothingQuality = "high";
    g.clearRect(0, 0, px, px);
    const { x, y, side } = photo.crop;
    g.drawImage(photo.picture, x, y, side, side, 0, 0, px, px);
  };
  const set = (crop: Crop) => {
    photo.crop = crop;
    const z = zoomOf(size, crop);
    zoom.value = String(z);
    zoom.setAttribute("aria-valuetext", `${Math.round(z * 100)}%`);
    if (!queued) {
      queued = true;
      requestAnimationFrame(paint);
    }
  };
  // Drawn when it gets its size, and again when that changes (a phone turned, a window resized)
  const sized = new ResizeObserver(paint);
  sized.observe(frame);
  signal.addEventListener("abort", () => sized.disconnect(), { once: true });
  // Every listener goes with the photo. Only the wheel and the keys cancel what the browser would do (scroll the page)
  const listen = <K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K, on: (e: HTMLElementEventMap[K]) => void, passive = true) =>
    target.addEventListener(type, on, { signal, passive });

  /** Where a point of the screen falls on the square, 0 to 1 each way */
  const on = (cx: number, cy: number): [number, number] => {
    const r = frame.getBoundingClientRect();
    return [(cx - r.left) / r.width, (cy - r.top) / r.height];
  };

  // One pointer drags the picture; two pinch it closer or farther, around the point between them, and move it with them
  const pointers = new Map<number, { x: number; y: number }>();
  const between = () => {
    const [a, b] = [...pointers.values()];
    return { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2, apart: Math.hypot(a!.x - b!.x, a!.y - b!.y) };
  };
  listen(frame, "pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (pointers.size >= 2) return;
    try {
      frame.setPointerCapture(e.pointerId);
    } catch {
      // Without capture, leaving the frame ends the drag (pointerleave, below)
    }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    frame.classList.add("dragging");
  });
  listen(frame, "pointermove", (e) => {
    const was = pointers.get(e.pointerId);
    if (!was) return;
    const width = frame.getBoundingClientRect().width;
    if (pointers.size === 1) {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      set(moveBy(size, photo.crop, (e.clientX - was.x) / width, (e.clientY - was.y) / width));
      return;
    }
    const before = between();
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const after = between();
    const moved = moveBy(size, photo.crop, (after.x - before.x) / width, (after.y - before.y) / width);
    set(before.apart ? zoomTo(size, moved, zoomOf(size, moved) * (after.apart / before.apart), ...on(after.x, after.y)) : moved);
  });
  const lift = (e: PointerEvent) => {
    pointers.delete(e.pointerId);
    if (!pointers.size) frame.classList.remove("dragging");
  };
  // While captured, a pointer never leaves the frame: pointerleave comes only after it is let go, or without capture
  for (const type of ["pointerup", "pointercancel", "lostpointercapture", "pointerleave"] as const) listen(frame, type, lift);

  // The wheel (and a touchpad's pinch, which comes as one) zooms around the pointer, instead of scrolling the page;
  // over a photo that can't be zoomed, the page scrolls as anywhere else
  if (most > 1) {
    listen(
      frame,
      "wheel",
      (e) => {
        e.preventDefault();
        const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? frame.clientHeight : 1;
        set(zoomTo(size, photo.crop, zoomOf(size, photo.crop) * Math.exp(-e.deltaY * unit * WHEEL_ZOOM), ...on(e.clientX, e.clientY)));
      },
      false,
    );
  }

  listen(
    frame,
    "keydown",
    (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const move = MOVES[e.key];
      const z = zoomOf(size, photo.crop);
      if (move) {
        const step = e.shiftKey ? 0.25 : 0.05;
        set(moveBy(size, photo.crop, move[0] * step, move[1] * step));
      } else if (e.key === "+" || e.key === "=") set(zoomTo(size, photo.crop, z * KEY_ZOOM));
      else if (e.key === "-" || e.key === "_") set(zoomTo(size, photo.crop, z / KEY_ZOOM));
      else return;
      e.preventDefault();
    },
    false,
  );
  listen(zoom, "input", () => set(zoomTo(size, photo.crop, Number(zoom.value))));

  set(fit(size, photo.crop));
  return h(
    "div",
    { class: "photo-crop" },
    frame,
    h("div", { class: "crop-zoom" }, h("label", { for: zoom.id, class: "muted small" }, "Zoom"), zoom),
  );
}
