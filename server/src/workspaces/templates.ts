// The templates a new workspace can start from: the folders that ship with the server (examples/) and the instance's
// own (templatesDir in the config), which win over a built-in one with the same name.
//
// Besides its files, a template can say what a workspace made from it starts with: its icon, its tags and the line of
// its top-level folders. That goes in `.fontego/template.toml` inside the template's folder. `.fontego` is a name no
// workspace can hold (normalizePath refuses it, and the built-in ignore rules leave it out), so the file never comes
// in as content, through any door, without a list of exceptions to keep. The server reads nothing else of a template:
// what its files mean is the template's business.

import {
  FolderDescriptionBody,
  isNoIcon,
  isWorkspaceIcon,
  MAX_FOLDER_DESCRIPTIONS,
  normalizePath,
  PathError,
  TagList,
  TEMPLATE_NAME,
  z,
  type TemplateInfo,
  type WorkspaceIcon,
} from "@fontego/core";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.ts";
import { ApiError } from "../errors.ts";

/** The templates that ship with the server: the sample workspaces in examples/. */
const BUILT_IN_TEMPLATES = fileURLToPath(new URL("../../../examples", import.meta.url));

/** Where a template says what a workspace made from it starts with, inside its folder. */
export const TEMPLATE_MANIFEST = ".fontego/template.toml";

/** A manifest is a few lines; anything this big isn't one. */
const MAX_MANIFEST_BYTES = 64 * 1024;

/** A template as the server uses it: what the API lists, plus its folder and its folders' lines. */
export interface Template extends TemplateInfo {
  dir: string;
  lines: Array<{ path: string; description: string }>;
}

const Manifest = z
  .object({
    icon: z.string().optional(),
    tags: z.array(z.string()).optional(),
    folders: z.record(z.string(), z.string()).optional(),
  })
  .strict();

/** What a template's manifest says, or what is wrong with it: the first problem, for people. */
type Read = { icon: WorkspaceIcon | null; tags: string[]; lines: Template["lines"] } | { problem: string };

function readManifest(dir: string): Read {
  const file = join(dir, TEMPLATE_MANIFEST);
  if (!existsSync(file)) return { icon: null, tags: [], lines: [] };
  const where = TEMPLATE_MANIFEST;
  let text: string;
  try {
    if (statSync(file).size > MAX_MANIFEST_BYTES) return { problem: `${where} is over ${MAX_MANIFEST_BYTES / 1024} KiB` };
    text = readFileSync(file, "utf8");
  } catch (e) {
    return { problem: `${where} can't be read: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}` };
  }
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(text);
  } catch (e) {
    return { problem: `${where} isn't valid TOML: ${(e as Error).message}` };
  }
  const parsed = Manifest.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const key = issue.code === "unrecognized_keys" ? issue.keys.join(", ") : issue.path.join(".");
    return {
      problem:
        issue.code === "unrecognized_keys"
          ? `${where} has keys a template doesn't take (${key}): only icon, tags and [folders]`
          : `${where}: ${key} ${issue.message}`,
    };
  }
  const m = parsed.data;
  // The icon by the API's own rule: any case, and empty or "none" for none
  const icon = isNoIcon(m.icon) ? null : m.icon!.trim().toLowerCase();
  if (icon !== null && !isWorkspaceIcon(icon)) return { problem: `${where}: icon "${m.icon}" is not one of Fontego's icons (fontego workspace icons)` };
  const tags = TagList.safeParse(m.tags ?? []);
  if (!tags.success) return { problem: `${where}: tags: ${tags.error.issues[0]!.message}` };
  const entries = Object.entries(m.folders ?? {});
  if (entries.length > MAX_FOLDER_DESCRIPTIONS) return { problem: `${where}: [folders] has ${entries.length} lines, and a workspace takes ${MAX_FOLDER_DESCRIPTIONS}` };
  const lines: Template["lines"] = [];
  for (const [folder, description] of entries) {
    let path: string;
    try {
      path = normalizePath(folder.replace(/\/+$/, ""));
    } catch (e) {
      if (e instanceof PathError) return { problem: `${where}: [folders] "${folder}": ${e.message}` };
      throw e;
    }
    if (path.includes("/")) return { problem: `${where}: [folders] "${folder}" isn't a top-level folder; only those take a line` };
    const full = join(dir, path);
    if (!existsSync(full) || !statSync(full).isDirectory()) return { problem: `${where}: [folders] "${folder}" isn't a folder of the template` };
    const line = FolderDescriptionBody.safeParse({ description });
    if (!line.success) return { problem: `${where}: [folders] "${folder}": ${line.error.issues[0]!.message}` };
    lines.push({ path, description: line.data.description });
  }
  return { icon: icon as WorkspaceIcon | null, tags: tags.data, lines };
}

function readmeLine(dir: string): string {
  try {
    const line = readFileSync(join(dir, "README.md"), "utf8").split("\n").find((l) => l.trim());
    return (line ?? "").replace(/^#+\s*/, "").trim();
  } catch {
    return "";
  }
}

/**
 * The templates new workspaces can start from, each with what its manifest says or what is wrong with it, and the
 * folders of templates that couldn't be read (doctor says so). A folder that can't be read, or an entry in it that
 * can't (a dangling link), never keeps the others from being used.
 */
export function readTemplates(config: Config): { templates: Template[]; unreadable: string[] } {
  const found = new Map<string, Template>();
  const unreadable: string[] = [];
  for (const [root, from] of [
    [BUILT_IN_TEMPLATES, "built-in"],
    [config.templatesDir, "instance"],
  ] as const) {
    if (!root || !existsSync(root)) continue;
    let names: string[];
    try {
      names = readdirSync(root).sort();
    } catch (e) {
      unreadable.push(`${root} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
      continue;
    }
    for (const name of names) {
      const dir = join(root, name);
      let isFolder = false;
      try {
        isFolder = statSync(dir).isDirectory();
      } catch {
        // A link to nothing, or something gone meanwhile: not a template
      }
      if (!TEMPLATE_NAME.test(name) || !isFolder) continue;
      const read = readManifest(dir);
      const base = { name, description: readmeLine(dir), from, dir };
      found.set(
        name,
        "problem" in read
          ? { ...base, icon: null, tags: [], folders: 0, lines: [], problem: read.problem }
          : { ...base, icon: read.icon, tags: read.tags, folders: read.lines.length, lines: read.lines },
      );
    }
  }
  return { templates: [...found.values()], unreadable };
}

/** The templates new workspaces can start from (readTemplates, without what couldn't be read). */
export const listTemplates = (config: Config): Template[] => readTemplates(config).templates;

/** What a template is, as the API lists it. */
export const templateInfo = ({ dir: _, lines: __, ...info }: Template): TemplateInfo => info;

/** A template to make a workspace from: 404 when there is none of that name, 422 when its manifest is wrong. */
export function findTemplate(config: Config, name: string): Template {
  const all = listTemplates(config);
  const t = all.find((t) => t.name === name);
  if (!t) {
    const names = all.map((t) => t.name);
    throw new ApiError(404, "no_template", `There is no template "${name}".`, names.length ? `Templates here: ${names.join(", ")}.` : "This server has no templates.");
  }
  if (t.problem) {
    throw new ApiError(
      422,
      "invalid_template",
      `The template "${name}" can't be used: ${t.problem}.`,
      "Whoever runs the server fixes the template's file; fontego-server doctor lists every template with a problem.",
    );
  }
  return t;
}
