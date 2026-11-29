// Calling a tool is running its operation through the router (Api.as): the same access, validation, errors and log as
// the API, as the person the MCP already authenticated, from the client "mcp". What comes back is the API's data, and
// the text the CLI would print for it, cut when it is too long for an agent to read at once.

import { buildRequest, CommandInputError, renderOutput, textContent, type TemplateVars } from "@fontego/core";
import type { Caller, Api } from "../http/router.ts";
import type { Tool, ToolField } from "./tools.ts";

/** What a tool call answers (MCP's CallToolResult, as this server fills it). */
export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

/**
 * The most text an answer carries: about 10,000 tokens, under what agents take without a warning (Claude Code warns
 * past 10,000 and stops at 25,000 by default).
 */
export const MAX_TEXT = 40_000;
/** The most data (`structuredContent`), as JSON; past it the text alone goes, and says so. */
export const MAX_DATA = 64 * 1024;

const text = (t: string): ToolResult["content"] => [{ type: "text", text: t }];

/** An error, as the API gives it: `error:` and `hint:` for the model to read, and the whole of it as data. */
export function errorResult(error: { code: string; message: string; hint?: string; [k: string]: unknown }): ToolResult {
  return {
    isError: true,
    content: text([`error: ${error.message}`, ...(error.hint ? [`hint: ${error.hint}`] : [])].join("\n")),
    structuredContent: { error },
  };
}

/** The fields a tool takes, for a hint. */
const fieldList = (tool: Tool) => tool.fields.map((f) => `${f.key}${f.required ? "" : "?"}`).join(", ");

/** A value of the path or the query as its field takes it (a model may write 20 as "20"); null when it can't be. */
function word(field: ToolField, v: unknown): unknown {
  if (field.where === "body") return v;
  if (field.type === "number") return typeof v === "number" || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) ? v : null;
  if (field.type === "boolean") return typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : null;
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : null;
}

/** The arguments and flags of the tool's command, from the fields the model filled; or what is wrong with them. */
/**
 * The arguments and flags of the tool's command, from the fields the model filled, and the body's fields it set to
 * null (to clear something: a photo, an icon); or what is wrong with them.
 */
function valuesOf(tool: Tool, input: Record<string, unknown>): { args: Record<string, unknown>; flags: Record<string, unknown>; nulls: string[] } | ToolResult {
  const bad = (message: string) =>
    errorResult({ code: "invalid_arguments", message, hint: `${tool.name} takes: ${fieldList(tool) || "nothing"} (? for the ones that may be left out).` });
  const known = new Map(tool.fields.map((f) => [f.key, f]));
  const unknown = Object.keys(input).filter((k) => !known.has(k));
  if (unknown.length) return bad(`${tool.name} has no field ${unknown.map((k) => `"${k}"`).join(", ")}.`);
  const missing = tool.fields.filter((f) => f.required && (input[f.key] === undefined || input[f.key] === null));
  if (missing.length) return bad(`${tool.name} needs ${missing.map((f) => f.key).join(" and ")}.`);
  const args: Record<string, unknown> = {};
  const flags: Record<string, unknown> = {};
  const nulls: string[] = [];
  for (const f of tool.fields) {
    const raw = input[f.key];
    if (raw === undefined) continue;
    // null is a value only for the body, whose schema says whether it takes it (the router checks); elsewhere, left out
    if (raw === null) {
      if (f.where === "body") nulls.push(f.target);
      continue;
    }
    const v = word(f, raw);
    if (v === null) return bad(`${f.key} takes ${f.type === "number" ? "a number" : f.type === "boolean" ? "true or false" : "text"}.`);
    (f.kind === "arg" ? args : flags)[f.name] = v;
  }
  return { args, flags, nulls };
}

/** Text cut at a line's end before `max`, and what was left out; a line longer than `max` is cut where it reaches it. */
export function cutLines(full: string, max = MAX_TEXT): { shown: string; lines: number; cut: boolean; midLine: boolean } {
  if (full.length <= max) return { shown: full, lines: countLines(full), cut: false, midLine: false };
  const end = full.lastIndexOf("\n", max - 1);
  if (end < 0) return { shown: full.slice(0, max), lines: 0, cut: true, midLine: true };
  const shown = full.slice(0, end + 1);
  return { shown, lines: countLines(shown), cut: true, midLine: false };
}

/** Lines as files count them: the last one may lack its "\n"; empty text has none. */
export const countLines = (t: string) => (t === "" ? 0 : t.split("\n").length - (t.endsWith("\n") ? 1 : 0));

const kb = (n: number) => (n < 1024 * 1024 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** The fields of this tool that ask for less (a page, a folder, a filter), for the notice of a cut answer. */
function narrowers(tool: Tool): string[] {
  const asks = new Set(["limit", "path", "since", "person", "kind", "workspace", "cursor", "rev"]);
  return tool.fields.filter((f) => !f.required && asks.has(f.key)).map((f) => f.key);
}

/**
 * A file's content (`cat`): its text, cut by lines with how to ask for the next ones; a binary only by its data. The
 * data holds the text too, as `fontego cat --json` gives it: some clients (Claude Code) show the model the data alone.
 */
async function fileResult(tool: Tool, input: Record<string, unknown>, res: Response): Promise<ToolResult> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  const path = typeof input.path === "string" ? input.path : "";
  const meta = {
    path,
    hash: res.headers.get("x-blob-hash"),
    mode: res.headers.get("x-file-mode"),
    rev: res.headers.get("x-rev"),
  };
  const content = textContent(bytes);
  if (content === null) {
    const notice =
      `${path} isn't text (${kb(bytes.length)}, hash ${meta.hash}), so it isn't shown here. ` +
      "To get it, download it from the web app, or with fontego cat on a machine: fontego cat WORKSPACE PATH > FILE.";
    return { content: text(notice), structuredContent: { ...meta, text: false, size: bytes.length, notice } };
  }
  // The lines this answer holds: the range the API gave (x-lines), or the whole file from line 1.
  const range = /^(\d+)-(\d+)$/.exec(res.headers.get("x-lines") ?? "");
  const first = range ? Number(range[1]) : 1;
  const total = Number(res.headers.get("x-total-lines") ?? "") || first - 1 + countLines(content);
  // Cut at MAX_TEXT, and further when its JSON (quotes, backslashes and control characters take more) would pass MAX_DATA.
  let c = cutLines(content);
  for (let max = MAX_TEXT; JSON.stringify(c.shown).length > MAX_DATA - 2048 && max > 1; ) {
    max = Math.floor((max * (MAX_DATA - 2048)) / JSON.stringify(c.shown).length) - 1;
    c = cutLines(content, max);
  }
  const last = first - 1 + c.lines;
  let notice = "";
  if (c.midLine) {
    notice = `Cut: line ${first} alone is longer than ${c.shown.length} characters, so only its start is shown. Download the file from the web app to read it whole.`;
  } else if (c.cut || last < total) {
    notice = `Lines ${first}-${last} of ${total}. The rest: ${tool.name} with lines "${last + 1}-" (or a range, such as "${last + 1}-${last + 400}").`;
  }
  return {
    content: text(c.shown + (notice ? `\n\n[${notice}]` : "")),
    structuredContent: {
      ...meta,
      text: true,
      lines: c.midLine ? `${first}-${first}` : `${first}-${last}`,
      totalLines: total,
      complete: !c.cut && first === 1 && last >= total,
      ...(notice ? { notice } : {}),
      content: c.shown,
    },
  };
}

/** Data, and the text the CLI would print for it, each within its limit. */
function dataResult(tool: Tool, data: unknown, vars: TemplateVars): ToolResult {
  const full = renderOutput(tool.spec.output, data, vars);
  const c = cutLines(full);
  const json = JSON.stringify(data);
  const fits = json.length <= MAX_DATA;
  const ask = narrowers(tool);
  const other = tool.op.mcp && "less" in tool.op.mcp ? tool.op.mcp.less : undefined;
  const less = `Ask for less${ask.length ? ` (${ask.join(", ")})` : ""}${other ? `, or ${other}` : ""}.`;
  const notes = [
    ...(c.cut ? [`Cut: ${c.midLine ? "this shows the start of a long line" : `this shows ${c.lines} of ${countLines(full)} lines`}. ${less}`] : []),
    ...(!fits ? [`The data behind it (${kb(json.length)}) is too long to come with it. ${c.cut ? "" : less}`.trim()] : []),
  ];
  return {
    content: text(c.shown.replace(/\n$/, "") + (notes.length ? `\n\n[${notes.join(" ")}]` : "")),
    ...(fits ? { structuredContent: data } : {}),
  };
}

/** Runs a tool for someone: its request, through the router as them, and what it answers. */
export async function callTool(api: Api, tool: Tool, input: Record<string, unknown>, caller: Caller, origin: string, vars: TemplateVars): Promise<ToolResult> {
  const values = valuesOf(tool, input);
  if ("content" in values) return values;
  let req: ReturnType<typeof buildRequest>;
  try {
    req = buildRequest(tool.spec, values);
    if (values.nulls.length) req.body = { ...(req.body as Record<string, unknown> | undefined), ...Object.fromEntries(values.nulls.map((k) => [k, null])) };
  } catch (e) {
    if (e instanceof CommandInputError) return errorResult({ code: "invalid_arguments", message: e.message, hint: `${tool.name} takes: ${fieldList(tool)}.` });
    throw e;
  }
  const url = new URL(req.path, origin);
  url.search = req.query.toString();
  const res = await api.as(
    new Request(url.href, {
      method: req.method,
      headers: req.body !== undefined ? { "content-type": "application/json" } : {},
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
    }),
    caller,
  );
  if (res.status >= 400) {
    const body = (await res.json().catch(() => null)) as { error?: { code: string; message: string; hint?: string } } | null;
    return errorResult(body?.error ?? { code: "http_error", message: `The API answered ${res.status}.` });
  }
  if (tool.spec.output.kind === "raw") return fileResult(tool, input, res);
  const data: unknown = (res.headers.get("content-type") ?? "").includes("json") ? await res.json() : await res.text();
  const shown = Object.fromEntries(
    Object.entries({ ...values.args, ...values.flags }).filter(([name]) => !tool.spec.args?.find((a) => a.name === name)?.secret),
  );
  return dataResult(tool, data, { ...vars, ...shown });
}
