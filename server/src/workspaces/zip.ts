// Reading a zip file to import it (import.ts), with nothing but node:zlib. Only what a folder needs: files, their
// executable bit and symlinks, from the central directory. Never extracted to disk: each file is read into memory
// when asked for, and a file that inflates past the size limit stops there, so a zip bomb can't fill the server.

import { inflateRawSync } from "node:zlib";

export interface ZipEntry {
  path: string;
  /** 100644, 100755 or 120000, from the Unix mode a zip made on Unix keeps */
  mode: string;
  /** Uncompressed size, as the zip says */
  size: number;
  /** The bytes, at most `limit`; throws ZipEntryError when it can't be read */
  read(limit: number): Uint8Array;
}

export class ZipError extends Error {}

/** A file inside the zip that can't be read: encrypted, compressed in a way this doesn't know, or bigger than it said. */
export class ZipEntryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

function decodeName(bytes: Uint8Array, utf8Flag: boolean): string {
  if (utf8Flag) return new TextDecoder().decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return String.fromCharCode(...bytes); // old zips use the PC's code page; Latin-1 is close enough for names
  }
}

/** The files in a zip, folders left out (they come from the paths). */
export function readZip(zip: Uint8Array): ZipEntry[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // The end-of-central-directory record is in the last 22 bytes, plus a comment of up to 64 KiB.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("This is not a zip file.");
  const count = view.getUint16(eocd + 10, true);
  const offset = view.getUint32(eocd + 16, true);
  if (count === 0xffff || offset === 0xffffffff) {
    throw new ZipError("Zip64 archives (over 4 GB or 65,535 files) aren't supported yet. Unzip it and import the folder.");
  }

  const entries: ZipEntry[] = [];
  let p = offset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > zip.length || view.getUint32(p, true) !== CENTRAL) throw new ZipError("The zip's list of files is damaged.");
    const madeBy = view.getUint16(p + 4, true) >> 8;
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const compressed = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const external = view.getUint32(p + 38, true);
    const local = view.getUint32(p + 42, true);
    const name = decodeName(zip.subarray(p + 46, p + 46 + nameLen), (flags & 0x800) !== 0);
    p += 46 + nameLen + extraLen + commentLen;

    const unixMode = madeBy === 3 ? external >>> 16 : 0;
    const type = unixMode & 0o170000;
    if (name.endsWith("/") || type === 0o040000) continue;
    const mode = type === 0o120000 ? "120000" : unixMode & 0o111 ? "100755" : "100644";

    entries.push({
      path: name,
      mode,
      size,
      read(limit: number): Uint8Array {
        if (flags & 1) throw new ZipEntryError("encrypted", `${name} is encrypted in the zip.`);
        if (local + 30 > zip.length || view.getUint32(local, true) !== LOCAL) throw new ZipEntryError("damaged", `${name} is damaged in the zip.`);
        const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        const data = zip.subarray(start, start + compressed);
        if (method === 0) return data.slice(0, Math.min(data.length, limit + 1));
        if (method !== 8) throw new ZipEntryError("unsupported_compression", `${name} uses a compression this server doesn't read (method ${method}).`);
        try {
          return new Uint8Array(inflateRawSync(data, { maxOutputLength: limit + 1 }));
        } catch (e) {
          if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" || e instanceof RangeError) {
            throw new ZipEntryError("file_too_large", `${name} is larger than ${limit} bytes once unzipped; the limit is ${limit}.`);
          }
          throw new ZipEntryError("damaged", `${name} is damaged in the zip.`);
        }
      },
    });
  }
  return entries;
}
