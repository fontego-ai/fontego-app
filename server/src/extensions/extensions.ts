// The extensions installed with this server: the folders in its config's extensionsDir, one each, named by the
// extension's id. An extension adds views to a workspace, pages the web app shows in a sandboxed frame; they run in the
// browser of whoever looks, and read the workspace only through the web app (web/src/workspace/extension.ts), with that
// person's permissions. The server reads each one's fontego-extension.json and serves its files (files.ts), and
// never runs any of its code: what an extension does is its own business.
//
// An extension with a problem (a manifest that can't be read or says something it can't, a page that isn't there) is
// listed with it, and nothing of it is offered or served until it is fixed, as with templates.

import {
  EXTENSION_FILES_PREFIX,
  EXTENSION_ID,
  EXTENSION_MANIFEST,
  EXTENSION_VIEW_PLACES,
  z,
  type ExtensionInfo,
  type ExtensionView,
} from "@fontego/core";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import type { Config } from "../config.ts";

/** A manifest is a few lines; anything this big isn't one. */
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_VIEWS = 10;

const ID_RULE = "is lowercase letters, digits and dashes (up to 40, starting with a letter or a digit)";

const View = z
  .object({
    id: z.string().regex(EXTENSION_ID, ID_RULE),
    name: z.string().trim().min(1, "is empty").max(40, "is over 40 characters"),
    where: z.enum(EXTENSION_VIEW_PLACES, `is where the view shows: ${EXTENSION_VIEW_PLACES.join(" or ")}`),
    page: z.string().min(1, "is empty").max(200, "is over 200 characters"),
  })
  .strict();

const Manifest = z
  .object({
    id: z.string().regex(EXTENSION_ID, ID_RULE),
    name: z.string().trim().min(1, "is empty").max(60, "is over 60 characters"),
    version: z.string().trim().min(1, "is empty").max(40, "is over 40 characters"),
    description: z.string().trim().max(300, "is over 300 characters").optional(),
    views: z.array(View).min(1, "is empty: an extension adds at least one view").max(MAX_VIEWS, `has more than ${MAX_VIEWS} views`),
  })
  .strict();

/** An extension as the server uses it: what the API lists, and the real folder its files are served from. */
export interface Extension extends ExtensionInfo {
  /** Its folder, links resolved; null when it has a problem */
  dir: string | null;
}

/**
 * A path inside an extension's folder, as its manifest or an address gives it: names joined by `/`, none empty, `.`,
 * `..` or hidden (starting with a dot), and no backslash, colon or control character. Null when it isn't one.
 */
export function safeSegments(path: string): string[] | null {
  const parts = path.split("/");
  for (const p of parts) {
    if (!p || p.startsWith(".") || /[\\:\u0000-\u001f\u007f]/.test(p)) return null;
  }
  return parts;
}

/** The real path of a regular file inside a folder (both with links resolved), or null when it isn't one there. */
export function fileInside(dir: string, segments: string[]): { path: string; size: number; mtimeMs: number } | null {
  try {
    const real = realpathSync(join(dir, ...segments));
    if (!real.startsWith(dir + sep)) return null;
    const st = statSync(real);
    return st.isFile() ? { path: real, size: st.size, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}

const encodePath = (segments: string[]) => segments.map(encodeURIComponent).join("/");

/** The first problem of a manifest that doesn't fit, for people: "views.0.where is where the view shows: files". */
function problemOf(error: z.ZodError): string {
  const issue = error.issues[0]!;
  if (issue.code === "unrecognized_keys") {
    const where = issue.path.length ? ` in ${issue.path.join(".")}` : "";
    return `${EXTENSION_MANIFEST} has keys an extension doesn't take${where} (${issue.keys.join(", ")})`;
  }
  const key = issue.path.join(".");
  return `${EXTENSION_MANIFEST}: ${key ? `${key} ` : ""}${issue.message}`;
}

/** One extension, from its folder: what its manifest says, or what is wrong with it. */
function readExtension(root: string, name: string): Extension {
  const broken = (problem: string, read: { name?: unknown; version?: unknown } = {}): Extension => ({
    id: name,
    name: typeof read.name === "string" && read.name.trim() ? read.name.trim().slice(0, 60) : name,
    version: typeof read.version === "string" ? read.version.trim().slice(0, 40) : "",
    description: null,
    views: [],
    problem,
    dir: null,
  });
  if (!EXTENSION_ID.test(name)) return broken(`its folder's name can't be an extension's id: it ${ID_RULE}`);
  const folder = join(root, name);
  const file = join(folder, EXTENSION_MANIFEST);
  let text: string;
  try {
    if (!existsSync(file)) return broken(`it has no ${EXTENSION_MANIFEST}`);
    if (statSync(file).size > MAX_MANIFEST_BYTES) return broken(`${EXTENSION_MANIFEST} is over ${MAX_MANIFEST_BYTES / 1024} KiB`);
    text = readFileSync(file, "utf8");
  } catch (e) {
    return broken(`${EXTENSION_MANIFEST} can't be read: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return broken(`${EXTENSION_MANIFEST} isn't valid JSON: ${(e as Error).message}`);
  }
  const loose = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const parsed = Manifest.safeParse(raw);
  if (!parsed.success) return broken(problemOf(parsed.error), loose);
  const m = parsed.data;
  if (m.id !== name) return broken(`${EXTENSION_MANIFEST}: id is "${m.id}", and it must be its folder's name, "${name}"`, m);
  let dir: string;
  try {
    dir = realpathSync(folder);
  } catch (e) {
    return broken(`its folder can't be read: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`, m);
  }
  const views: ExtensionView[] = [];
  for (const [i, v] of m.views.entries()) {
    if (views.some((x) => x.id === v.id)) return broken(`${EXTENSION_MANIFEST}: views.${i}.id "${v.id}" is there twice`, m);
    const page = safeSegments(v.page);
    if (!page) return broken(`${EXTENSION_MANIFEST}: views.${i}.page "${v.page}" isn't a path inside the extension's folder (names joined by /, none hidden)`, m);
    if (!/\.html?$/i.test(page.at(-1)!)) return broken(`${EXTENSION_MANIFEST}: views.${i}.page "${v.page}" isn't an HTML page`, m);
    if (!fileInside(dir, page)) return broken(`${EXTENSION_MANIFEST}: views.${i}.page "${v.page}" isn't a file of the extension`, m);
    views.push({ id: v.id, name: v.name, where: v.where, url: `${EXTENSION_FILES_PREFIX}${name}/${encodePath(page)}` });
  }
  return { id: m.id, name: m.name, version: m.version, description: m.description || null, views, dir };
}

/**
 * The extensions in this instance's extensionsDir, by id, each with what its manifest says or what is wrong with it,
 * and the folder itself when it can't be read (doctor says so). Hidden entries and anything that isn't a folder are
 * left out; one folder that can't be read never keeps the others from working.
 */
export function readExtensions(config: Config): { extensions: Extension[]; unreadable: string | null } {
  const root = config.extensionsDir;
  if (!root || !existsSync(root)) return { extensions: [], unreadable: null };
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch (e) {
    return { extensions: [], unreadable: `${root} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})` };
  }
  const extensions: Extension[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    let isFolder = false;
    try {
      isFolder = statSync(join(root, name)).isDirectory();
    } catch {
      // A link to nothing, or something gone meanwhile: not an extension
    }
    if (isFolder) extensions.push(readExtension(root, name));
  }
  return { extensions, unreadable: null };
}

/** What an extension is, as the API lists it. */
export const extensionInfo = ({ dir: _, problem, ...info }: Extension): ExtensionInfo => (problem ? { ...info, problem } : info);

/** One extension that works, to serve its files: null when there is none of that id, or it has a problem. */
export function servedExtension(config: Config, id: string): Extension | null {
  const root = config.extensionsDir;
  if (!root || !EXTENSION_ID.test(id)) return null;
  try {
    if (!statSync(join(root, id)).isDirectory()) return null;
  } catch {
    return null;
  }
  const ext = readExtension(root, id);
  return ext.problem || !ext.dir ? null : ext;
}
