// Pictures for the photo tests, made here rather than kept as files: plain ones, and ones that carry inside what a
// phone puts in a photo (where it was taken, the camera, the orientation), plus XMP, comments, text chunks and a colour
// profile, each with a marker the tests look for in what the server keeps.

import { deflateSync } from "node:zlib";
import { readPng, writePng } from "../src/accounts/images.ts";

export type Colour = [number, number, number, number];
export const RED: Colour = [255, 0, 0, 255];
export const GREEN: Colour = [0, 255, 0, 255];
export const BLUE: Colour = [0, 0, 255, 255];

/** What the extras carry: none of it may reach what the server keeps */
export const MARKERS = ["TestPhone", "secret-xmp", "secret-comment", "secret-text", "secret-icc", "Exif", "XMP", "xmpmeta"];

/** A PNG of vertical bands of the same width, left to right */
export function bands(width: number, height: number, colours: Colour[]): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgba.set(colours[Math.min(colours.length - 1, Math.floor((x * colours.length) / width))]!, (y * width + x) * 4);
  }
  return writePng({ width, height, rgba });
}

export const jpeg = (png: Uint8Array) => new Bun.Image(png).jpeg({ quality: 95 }).bytes();
export const webp = (png: Uint8Array) => new Bun.Image(png).webp({ lossless: true }).bytes();

/** The pixels of an image, any format Bun reads */
export async function pixels(image: Uint8Array) {
  const px = readPng(await new Bun.Image(image).png({ compressionLevel: 0 }).bytes());
  return { ...px, at: (x: number, y: number): Colour => [...px.rgba.subarray((y * px.width + x) * 4, (y * px.width + x) * 4 + 4)] as Colour };
}

/** Whether a colour is close to another (a lossy encoder moves them a little) */
export const near = (a: Colour, b: Colour, by = 40) => a.every((v, i) => Math.abs(v - b[i]!) <= by);

/** EXIF as a phone writes it, as a TIFF: the camera (Make), the orientation and where it was taken (GPS) */
function exifTiff(orientation: number): Uint8Array {
  const b: number[] = [];
  const u16 = (v: number) => b.push(v & 255, (v >> 8) & 255);
  const u32 = (v: number) => b.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255);
  b.push(0x49, 0x49);
  u16(42);
  u32(8);
  const make = "TestPhone\0";
  const makeAt = 8 + 2 + 3 * 12 + 4;
  const gpsAt = makeAt + make.length;
  u16(3);
  (u16(0x010f), u16(2), u32(make.length), u32(makeAt)); // Make
  (u16(0x0112), u16(3), u32(1), u16(orientation), u16(0)); // Orientation
  (u16(0x8825), u16(4), u32(1), u32(gpsAt)); // GPS IFD
  u32(0);
  for (const c of make) b.push(c.charCodeAt(0));
  const latAt = gpsAt + 2 + 2 * 12 + 4;
  u16(2);
  (u16(0x0001), u16(2), u32(2), b.push(0x4e, 0, 0, 0)); // GPSLatitudeRef N
  (u16(0x0002), u16(5), u32(3), u32(latAt)); // GPSLatitude, three rationals
  u32(0);
  for (const [n, d] of [[40, 1], [24, 1], [1234, 100]]) (u32(n!), u32(d!));
  return new Uint8Array(b);
}

const bytesOf = (s: string) => new TextEncoder().encode(s);
const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) (out.set(p, at), (at += p.length));
  return out;
};

const XMP = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description>secret-xmp</rdf:Description></rdf:RDF></x:xmpmeta>';

/** A JPEG with an EXIF segment (camera, orientation, GPS), an XMP one and a comment, right after its start */
export function jpegWithExtras(jpg: Uint8Array, orientation = 1): Uint8Array {
  const segment = (marker: number, body: Uint8Array) => join(new Uint8Array([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255]), body);
  const exif = segment(0xe1, join(bytesOf("Exif\0\0"), exifTiff(orientation)));
  const xmp = segment(0xe1, join(bytesOf("http://ns.adobe.com/xap/1.0/\0"), bytesOf(XMP)));
  const comment = segment(0xfe, bytesOf("secret-comment"));
  return join(jpg.subarray(0, 2), exif, xmp, comment, jpg.subarray(2));
}

function pngChunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, body.length);
  out.set(bytesOf(type), 4);
  out.set(body, 8);
  v.setUint32(8 + body.length, Bun.hash.crc32(out.subarray(4, 8 + body.length)) >>> 0);
  return out;
}

/** A PNG with a text chunk, an EXIF chunk (camera, GPS) and a colour profile, before its pixels */
export function pngWithExtras(png: Uint8Array): Uint8Array {
  const ihdrEnd = 8 + 12 + 13;
  return join(
    png.subarray(0, ihdrEnd),
    pngChunk("tEXt", bytesOf("Comment\0secret-text")),
    pngChunk("eXIf", exifTiff(1)),
    pngChunk("iCCP", join(bytesOf("secret-icc\0\0"), deflateSync(bytesOf("not really a colour profile, secret-icc")))),
    png.subarray(ihdrEnd),
  );
}

/** The chunks of a WebP, in order: its four-letter ids */
export function webpChunks(w: Uint8Array): string[] {
  const out: string[] = [];
  const v = new DataView(w.buffer, w.byteOffset, w.byteLength);
  for (let p = 12; p + 8 <= w.length; ) {
    out.push(String.fromCharCode(...w.subarray(p, p + 4)));
    const size = v.getUint32(p + 4, true);
    p += 8 + size + (size & 1);
  }
  return out;
}

/** The flags of a WebP's VP8X chunk, or 0 without one: 0x20 colour profile, 0x08 EXIF, 0x04 XMP */
export function webpFlags(w: Uint8Array): number {
  return String.fromCharCode(...w.subarray(12, 16)) === "VP8X" ? w[20]! : 0;
}

/** A WebP in its extended form, carrying an EXIF chunk (camera, GPS) and an XMP one beside its pixels */
export function webpWithExtras(simple: Uint8Array, width: number, height: number): Uint8Array {
  const chunk = (id: string, body: Uint8Array) => {
    const head = new Uint8Array(8);
    head.set(bytesOf(id));
    new DataView(head.buffer).setUint32(4, body.length, true);
    return join(head, body, body.length & 1 ? new Uint8Array(1) : new Uint8Array(0));
  };
  const image = simple.subarray(12); // its VP8 or VP8L chunk
  const vp8x = new Uint8Array(10);
  vp8x[0] = 0x08 | 0x04;
  for (const [at, v] of [[4, width - 1], [7, height - 1]]) for (let i = 0; i < 3; i++) vp8x[at! + i] = (v! >> (8 * i)) & 255;
  const body = join(bytesOf("WEBP"), chunk("VP8X", vp8x), image, chunk("EXIF", exifTiff(1)), chunk("XMP ", bytesOf(XMP)));
  const head = new Uint8Array(8);
  head.set(bytesOf("RIFF"));
  new DataView(head.buffer).setUint32(4, body.length, true);
  return join(head, body);
}

/** Bytes as text, to look for the markers */
export const asText = (b: Uint8Array) => Buffer.from(b).toString("latin1");
