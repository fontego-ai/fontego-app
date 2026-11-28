// A person's photo, from the file that came in to what is kept: the square in the middle, PHOTO_LIMITS.side pixels a
// side, in WebP, and nothing else. A square comes in whole: the web app sends the square the person chose, and through
// the CLI someone who wants another part crops it square first.
//
// Bun.Image (libjpeg-turbo, libspng and libwebp inside Bun itself: nothing to install) decodes, applies the EXIF
// orientation and resizes, but it doesn't crop. So it goes in two passes, with the crop in between, here:
//
//   1. Bun.Image turns the photo upright and shrinks it until its short side is `side` (never enlarging, the long side
//      at most WORKING_MAX), into an uncompressed PNG, which it always writes as 8-bit RGBA without interlacing;
//   2. the square in the middle of those pixels goes into a new PNG of three chunks (IHDR, IDAT, IEND), and Bun.Image
//      makes it `side` × `side` in WebP.
//
// What is kept is encoded here from pixels, so nothing the file carried survives: no EXIF (where it was taken, the
// camera, the date), XMP, IPTC, comments, text chunks, colour profile, or bytes hidden after the image. What comes in
// is known by its first bytes, never by a name or a header: a PNG, a JPEG or a WebP, never an SVG, which can carry
// code. The pixel limit is checked on the header, before any pixel is decoded, and one photo is worked at a time.

import { PHOTO_LIMITS } from "@fontego/core";
import { deflateSync, inflateSync } from "node:zlib";
import { ApiError } from "../errors.ts";
import { WorkGate } from "../work-gate.ts";

export type PhotoFormat = "png" | "jpeg" | "webp";

/** A photo as it is kept and served */
export interface Photo {
  bytes: Uint8Array;
  type: "image/webp";
}

/** The long side of the first pass at most: a 2048 × 256 working copy is 2 MB (a panorama past 8:1 loses detail) */
const WORKING_MAX = 2048;
const QUALITY = 85;

/**
 * One photo at a time, eight waiting: the worst one that fits the limits (a 50 MP WebP or PNG) takes about 400 MB for
 * half a second; a JPEG, which libjpeg-turbo decodes already shrunk, far less. The gate bounds the decoding; the request
 * that brings a photo is bounded, as every request, by the server's limit on bodies (server.ts), and a photo over its
 * bytes is refused on the length of its base64, before it is decoded (photoFromBase64).
 */
export const photoGate = new WorkGate(1, 8, "Too many photos are being read at once. Try again in a moment.");

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/** What a file is, by its first bytes: one of the three a photo may be, or null. */
export function sniffPhoto(b: Uint8Array): PhotoFormat | null {
  if (b.length >= 8 && ascii(b, 0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return "webp";
  return null;
}

/** A name for what a refused file seems to be, so the message can say it; null when it is nothing known. */
function seemsToBe(b: Uint8Array): string | null {
  const head = ascii(b, 0, Math.min(b.length, 1024));
  if (/<svg[\s>]/i.test(head)) return "SVG";
  if (head.startsWith("GIF8")) return "GIF";
  if (head.startsWith("BM")) return "BMP";
  if (head.startsWith("II*\0") || head.startsWith("MM\0*")) return "TIFF";
  const brand = head.slice(4, 12);
  if (brand === "ftypavif" || brand === "ftypavis") return "AVIF";
  if (/^ftyp(heic|heix|hevc|mif1|msf1)/.test(brand)) return "HEIC";
  return null;
}

const MB = 1024 * 1024;
const sizeText = (n: number) => `${(n / MB).toFixed(1).replace(/\.0$/, "")} MB`;
const LIMITS = `PNG, JPEG or WebP, up to ${sizeText(PHOTO_LIMITS.maxBytes)} and ${PHOTO_LIMITS.maxPixels / 1_000_000} megapixels`;

function unsupported(b: Uint8Array): ApiError {
  const kind = seemsToBe(b);
  const message =
    kind === "SVG"
      ? "That is an SVG, which can carry code, so it is never taken as a photo."
      : `That ${kind ? `is a ${kind}, not` : "isn't"} a PNG, JPEG or WebP image.`;
  return new ApiError(415, "unsupported_photo", message, `Save it as a JPEG or a PNG first. A photo is ${LIMITS}.`);
}

const tooLarge = (what: string) => new ApiError(413, "photo_too_large", what, `Make it smaller first. A photo is ${LIMITS}.`);

/** What a failed decode means for whoever sent the photo; anything unexpected stays a server error. */
function readError(e: unknown, b: Uint8Array): unknown {
  const code = (e as { code?: string }).code;
  if (code === "ERR_IMAGE_TOO_MANY_PIXELS") return tooLarge(`The photo has more than ${PHOTO_LIMITS.maxPixels / 1_000_000} megapixels.`);
  if (code === "ERR_IMAGE_UNKNOWN_FORMAT" || code === "ERR_IMAGE_FORMAT_UNSUPPORTED") return unsupported(b);
  if (code === "ERR_IMAGE_DECODE_FAILED") {
    return new ApiError(422, "invalid_photo", "That image can't be read: it looks damaged or cut short.", "Save it again, or choose another one.");
  }
  return e;
}

/** The photo to keep from its bytes in base64, as the API takes them: one too big is refused before it is decoded. */
export function photoFromBase64(base64: string): Promise<Photo> {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const size = (base64.length / 4) * 3 - padding;
  if (size > PHOTO_LIMITS.maxBytes) throw tooLarge(`The photo is ${sizeText(size)}; at most ${sizeText(PHOTO_LIMITS.maxBytes)}.`);
  return photoFromUpload(Buffer.from(base64, "base64"));
}

/**
 * The photo to keep from the bytes someone sent: checked (kind, bytes, pixels), turned upright, the square in the
 * middle, `side` pixels a side, in WebP, with nothing else of the file. Throws an ApiError that says what is wrong.
 */
export function photoFromUpload(bytes: Uint8Array): Promise<Photo> {
  if (bytes.length > PHOTO_LIMITS.maxBytes) throw tooLarge(`The photo is ${sizeText(bytes.length)}; at most ${sizeText(PHOTO_LIMITS.maxBytes)}.`);
  const format = sniffPhoto(bytes);
  if (!format) throw unsupported(bytes);
  // An animated WebP says so in its header (VP8X, flag 0x02): Bun doesn't read those, and it isn't damaged
  if (format === "webp" && ascii(bytes, 12, 16) === "VP8X" && (bytes[20]! & 0x02) !== 0) {
    throw new ApiError(415, "unsupported_photo", "That is an animated WebP; a photo is one picture.", `Save one frame of it as a PNG or a JPEG. A photo is ${LIMITS}.`);
  }
  return photoGate.run(async () => {
    try {
      return await square(bytes, format);
    } catch (e) {
      throw readError(e, bytes);
    }
  });
}

async function square(bytes: Uint8Array, format: PhotoFormat): Promise<Photo> {
  const side = PHOTO_LIMITS.side;
  const open = () => new Bun.Image(bytes, { maxPixels: PHOTO_LIMITS.maxPixels, autoOrient: true });
  const meta = await open().metadata();
  // Bun reads it as something else than its first bytes say: not what it claims to be.
  if (meta.format !== format) throw unsupported(bytes);
  // A square box whose side brings the short side to `side`, so the orientation doesn't matter.
  const short = Math.min(meta.width, meta.height);
  const long = Math.max(meta.width, meta.height);
  const box = Math.min(WORKING_MAX, Math.ceil((long * side) / short));
  const working = readPng(await open().resize(box, box, { fit: "inside", withoutEnlargement: true }).png({ compressionLevel: 0 }).bytes());
  const kept = await new Bun.Image(writePng(middleSquare(working))).resize(side, side, { fit: "fill" }).webp({ quality: QUALITY }).bytes();
  return { bytes: kept, type: "image/webp" };
}

// --- The working copy: Bun's own PNG, read and written here ---

interface Pixels {
  width: number;
  height: number;
  /** RGBA, 8 bits each, row after row */
  rgba: Uint8Array;
}

const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * The pixels of the PNG the first pass writes: 8-bit RGBA, not interlaced. Anything else is refused rather than
 * guessed at (it would mean Bun changed what it writes).
 */
export function readPng(png: Uint8Array): Pixels {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let width = 0;
  let height = 0;
  const data: Uint8Array[] = [];
  for (let p = SIGNATURE.length; p + 8 <= png.length; ) {
    const length = view.getUint32(p);
    const type = ascii(png, p + 4, p + 8);
    const body = png.subarray(p + 8, p + 8 + length);
    if (type === "IHDR") {
      width = view.getUint32(p + 8);
      height = view.getUint32(p + 12);
      const [depth, colour, , , interlace] = body.subarray(8, 13);
      if (depth !== 8 || colour !== 6 || interlace !== 0) throw new Error(`photo: unexpected working PNG (depth ${depth}, colour ${colour}, interlace ${interlace})`);
    } else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
    p += 12 + length;
  }
  if (!width || !height) throw new Error("photo: the working PNG has no header");
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 4;
  if (raw.length < height * (stride + 1)) throw new Error("photo: the working PNG is cut short");
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    const up = y > 0 ? rgba.subarray((y - 1) * stride, y * stride) : null;
    unfilter(filter, line, out, up);
  }
  return { width, height, rgba };
}

/** The five PNG filters (RFC 2083 §6), undone for one line of 4-byte pixels */
function unfilter(filter: number, line: Uint8Array, out: Uint8Array, up: Uint8Array | null) {
  for (let i = 0; i < line.length; i++) {
    const a = i >= 4 ? out[i - 4]! : 0;
    const b = up ? up[i]! : 0;
    const c = up && i >= 4 ? up[i - 4]! : 0;
    let v: number;
    if (filter === 0) v = 0;
    else if (filter === 1) v = a;
    else if (filter === 2) v = b;
    else if (filter === 3) v = (a + b) >> 1;
    else if (filter === 4) {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      v = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    } else throw new Error(`photo: unknown PNG filter ${filter}`);
    out[i] = (line[i]! + v) & 0xff;
  }
}

/** The square in the middle */
export function middleSquare(px: Pixels): Pixels {
  const s = Math.min(px.width, px.height);
  const x0 = Math.floor((px.width - s) / 2);
  const y0 = Math.floor((px.height - s) / 2);
  const rgba = new Uint8Array(s * s * 4);
  for (let y = 0; y < s; y++) rgba.set(px.rgba.subarray(((y0 + y) * px.width + x0) * 4, ((y0 + y) * px.width + x0 + s) * 4), y * s * 4);
  return { width: s, height: s, rgba };
}

/** A PNG with nothing but the pixels: IHDR, IDAT and IEND */
export function writePng(px: Pixels): Uint8Array {
  const stride = px.width * 4;
  const raw = new Uint8Array(px.height * (stride + 1));
  for (let y = 0; y < px.height; y++) raw.set(px.rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, px.width);
  v.setUint32(4, px.height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) (out.set(p, at), (at += p.length));
  return out;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  v.setUint32(8 + body.length, Bun.hash.crc32(out.subarray(4, 8 + body.length)) >>> 0);
  return out;
}
