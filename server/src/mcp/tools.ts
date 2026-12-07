// Every operation is also a tool of the MCP (docs/plan.md §14 quater): its name, description, fields and marks come
// from the command the operation declares for the CLI, and calling it runs that operation through the router
// (call.ts). Nothing here is written twice: a new operation with a command is a new tool.

import { BETA_MARK, roleAtLeast, withBetaMark, z, type BetaFeature, type CommandArg, type CommandFlag, type CommandSpec, type Role } from "@fontego/core";
import type { Workspaces } from "../workspaces/workspaces.ts";
import type { Principal } from "../identity.ts";
import { apiPath } from "../http/manifest.ts";
import type { Operation } from "../http/operation.ts";

type JsonSchema = Record<string, unknown>;

/** One field of a tool's input: an argument or a flag of its command, and where its value goes. */
export interface ToolField {
  /** Its name in the tool: WORKSPACE → workspace, --display-name → display_name */
  key: string;
  kind: "arg" | "flag";
  /** The argument's or the flag's own name, as the command has it */
  name: string;
  required: boolean;
  where: "path" | "query" | "body";
  /** Its key there: body.photo → photo */
  target: string;
  /** For a flag: what the CLI parses it as */
  type?: CommandFlag["type"];
  schema: JsonSchema;
}

export interface Tool {
  name: string;
  op: Operation;
  /** The command it comes from, with the request it makes (what GET /v1/commands publishes) */
  spec: CommandSpec;
  fields: ToolField[];
  /** What tools/list says of it */
  definition: {
    name: string;
    title: string;
    description: string;
    inputSchema: JsonSchema;
    annotations: { title: string; readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: false };
  };
}

/** The tool's name for a command: its words joined by "_", hyphens too (`admin users grant-admin` → admin_users_grant_admin). */
export const toolName = (command: string) => command.replace(/[ -]/g, "_");

/** A field's name for an argument or a flag: lowercase, "_" for "-"; a list takes the name of where it goes. */
export const fieldKey = (name: string) => name.toLowerCase().replace(/-/g, "_");

/** Who may run an operation, in a sentence for its description. */
function whoMay(op: Operation): string {
  const a = op.access;
  if ("command" in op.cli && op.cli.command.admin) return "Only server admins.";
  if (a === "public" || a === "user") return "Anyone signed in.";
  if (a === "session") return "Only when signed in as the person (a session), not with a token.";
  if (a === "serverAdmin") return "Only server admins.";
  return a.workspace === "reader" ? "Anyone who reads the workspace." : `${a.workspace === "editor" ? "Editors" : "Admins"} of the workspace.`;
}

/** The command line it stands for, so the hints of its errors, which speak of commands, read right. */
function usage(spec: CommandSpec): string {
  const args = (spec.args ?? []).map((a) => {
    const name = a.list ? `${a.name}...` : a.name;
    return a.optional ? `[${name}]` : name;
  });
  const flags = (spec.flags ?? []).map((f) => `[--${f.name}${f.type === "boolean" ? "" : ` ${f.value ?? "VALUE"}`}]`);
  return ["fontego", spec.name, ...args, ...flags].join(" ");
}

/** The JSON Schema of each field of a body or query schema, as GET /v1 gives them (z.toJSONSchema). */
function propertiesOf(schema: z.ZodType | undefined): { properties: Record<string, JsonSchema>; defs?: JsonSchema } {
  if (!schema) return { properties: {} };
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as JsonSchema;
  const properties: Record<string, JsonSchema> = {};
  // An object, or a union of objects: each field as the first that has it says.
  const parts = [json, ...((json.anyOf ?? json.oneOf ?? []) as JsonSchema[])];
  for (const p of parts) {
    for (const [k, v] of Object.entries((p.properties ?? {}) as Record<string, JsonSchema>)) if (!(k in properties)) properties[k] = v;
  }
  return { properties, ...(json.$defs ? { defs: json.$defs as JsonSchema } : {}) };
}

/** A schema says what its value is (a type, a list, a choice), not just "anything". */
const concrete = (s: JsonSchema | undefined): s is JsonSchema => !!s && ["type", "enum", "const", "anyOf", "oneOf", "$ref"].some((k) => k in s);

const TYPE_OF: Record<CommandFlag["type"], JsonSchema> = { string: { type: "string" }, number: { type: "number" }, boolean: { type: "boolean" } };

/** The tools that list something, by their path ("/workspaces/{}/members"): where an argument's values come from. */
type Lists = Map<string, string>;
const listKey = (path: string) => path.replace(/\{[^}]*\}/g, "{}");

/** An argument with nothing to say of itself: what it is, from the tool that lists its values ("one of workspaces"). */
function fromItsList(arg: CommandArg, lists: Lists): string {
  const c = arg.choices;
  if (!c || !("from" in c)) return arg.name;
  const tool = lists.get(listKey(c.from));
  const field = /^\{([A-Za-z0-9_.]+)\}$/.exec(c.value)?.[1];
  return tool ? `The ${arg.name.toLowerCase()}${field ? `: its ${field}` : ""}, as the tool ${tool} lists them` : arg.name;
}

/** What a field takes, as a schema for the model to fill. */
function fieldSchema(item: CommandArg | CommandFlag, kind: "arg" | "flag", where: ToolField["where"], zod: JsonSchema | undefined, lists: Lists): JsonSchema {
  const flag = kind === "flag" ? (item as CommandFlag) : null;
  const arg = kind === "arg" ? (item as CommandArg) : null;
  let schema: JsonSchema;
  if (where === "body" && concrete(zod)) {
    // The body takes its own types (a list, a number, an object): the API's schema says them.
    const { description: _, ...rest } = zod;
    schema = rest;
  } else {
    // The path and the query take words: the command's type, and what the API's schema adds to a word.
    schema = { ...(flag ? TYPE_OF[flag.type] : TYPE_OF.string) };
    if (zod?.type === "string" && schema.type === "string") for (const k of ["pattern", "enum", "minLength", "maxLength"]) if (k in zod) schema[k] = zod[k];
  }
  if (arg?.choices && "values" in arg.choices) schema.enum = arg.choices.values;
  if (flag?.default !== undefined) schema.default = flag.default;
  const notes = [
    item.description ?? (arg ? fromItsList(arg, lists) : ""),
    ...(arg?.secret ? ["A secret: it goes through your context, so prefer the command at a terminal, where it isn't echoed."] : []),
    ...(flag?.unset ? [`"${flag.unset}" sends none.`] : []),
    ...(flag?.file ? ["The content itself, as the API takes it (not a path: the server can't read your files)."] : []),
  ].filter(Boolean);
  // Each note a sentence of its own: a description may end without its full stop.
  const said = notes.map((n, i) => (i < notes.length - 1 && !/[.!?]$/.test(n) ? `${n}.` : n)).join(" ");
  return { ...schema, ...(said ? { description: said } : {}) };
}

function fieldsOf(op: Operation, spec: CommandSpec, lists: Lists): { fields: ToolField[]; defs?: JsonSchema } {
  const body = propertiesOf(op.body);
  const query = propertiesOf(op.query);
  const fields: ToolField[] = [];
  const add = (item: CommandArg | CommandFlag, kind: "arg" | "flag") => {
    const dot = item.to.indexOf(".");
    const where = item.to.slice(0, dot) as ToolField["where"];
    const key = item.to.slice(dot + 1);
    const zod = where === "body" ? body.properties[key] : where === "query" ? query.properties[key] : undefined;
    fields.push({
      // A list is named by where it goes, which says it holds several (PATH... → paths)
      key: kind === "arg" && (item as CommandArg).list ? fieldKey(key) : fieldKey(item.name),
      kind,
      name: item.name,
      required: kind === "arg" && !(item as CommandArg).optional,
      where,
      target: key,
      ...(kind === "flag" ? { type: (item as CommandFlag).type } : {}),
      schema: fieldSchema(item, kind, where, zod, lists),
    });
  };
  for (const a of spec.args ?? []) add(a, "arg");
  for (const f of spec.flags ?? []) add(f, "flag");
  // An argument and a flag of the same name (EMAIL, the person, and --email, their new one): the argument takes the
  // name of where it goes instead (person).
  for (const f of fields) {
    if (f.kind === "arg" && fields.some((g) => g !== f && g.key === f.key)) {
      const item = spec.args!.find((a) => a.name === f.name)!;
      f.key = fieldKey(item.to.slice(item.to.indexOf(".") + 1));
    }
  }
  return { fields, ...(body.defs ? { defs: body.defs } : {}) };
}

/** The tool an operation makes, or null: no command to make it from, or it says it has none. */
function toolOf(op: Operation, lists: Lists): Tool | null {
  if (!("command" in op.cli) || (op.mcp && "exempt" in op.mcp)) return null;
  const command = op.cli.command;
  const spec: CommandSpec = { ...command, request: { method: op.method, path: apiPath(op) } };
  const { fields, defs } = fieldsOf(op, spec, lists);
  const name = toolName(command.name);
  const own = op.mcp && !("exempt" in op.mcp) ? op.mcp : {};
  const said = own.description ?? command.summary;
  // A part in beta says so in its title and description, as fontego's help does
  const title = command.beta ? withBetaMark(command.summary) : command.summary;
  const reads = op.method === "GET";
  // A POST adds; a PUT, PATCH or DELETE may change or take away what is there, unless the operation says otherwise.
  const destructive = own.destructive ?? op.method !== "POST";
  return {
    name,
    op,
    spec,
    fields,
    definition: {
      name,
      title,
      description: `${command.beta ? `${BETA_MARK} ` : ""}${said.replace(/\.?$/, ".")} ${whoMay(op)} Same as: ${usage(spec)}`,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(fields.map((f) => [f.key, f.schema])),
        ...(fields.some((f) => f.required) ? { required: fields.filter((f) => f.required).map((f) => f.key) } : {}),
        additionalProperties: false,
        ...(defs ? { $defs: defs } : {}),
      },
      annotations: {
        title,
        readOnlyHint: reads,
        ...(reads ? {} : { destructiveHint: destructive, idempotentHint: op.method === "PUT" || op.method === "DELETE" }),
        openWorldHint: false,
      },
    },
  };
}

const catalogs = new WeakMap<Operation[], Map<string, Tool>>();

/** Every tool of these operations, by name, made once (like GET /v1/commands). */
export function toolCatalog(operations: Operation[]): Map<string, Tool> {
  const cached = catalogs.get(operations);
  if (cached) return cached;
  const tools = new Map<string, Tool>();
  const lists: Lists = new Map(
    operations.filter((op) => op.method === "GET" && "command" in op.cli).map((op) => [listKey(op.path), toolName((op.cli as { command: { name: string } }).command.name)]),
  );
  for (const op of operations) {
    const t = toolOf(op, lists);
    if (!t) continue;
    if (tools.has(t.name)) throw new Error(`Two operations make the tool ${t.name}`);
    tools.set(t.name, t);
  }
  catalogs.set(operations, tools);
  return tools;
}

/**
 * The tools someone can use, as the CLI's help shows them: what a session may do but a credential with a scope (a
 * token, an app's access) may not stays out, as do server admins' tools for everyone else, and a workspace's tools
 * for whoever has that role in none of the workspaces they reach (one query). The tools of a part in beta show only
 * while it is on here (`betaOn`).
 */
export function visibleTools(catalog: Map<string, Tool>, me: Principal, workspaces: Workspaces, betaOn: (f: BetaFeature) => boolean = () => false): Tool[] {
  const scoped = me.scope !== null;
  const admin = me.user.isAdmin && !scoped;
  let top: Role | null | undefined;
  const topRole = () => (top === undefined ? (top = workspaces.topRole(me)) : top);
  return [...catalog.values()].filter((t) => {
    const a = t.op.access;
    if (t.spec.beta && !betaOn(t.spec.beta)) return false;
    if (t.spec.admin && !admin) return false;
    if (a === "public" || a === "user") return true;
    if (a === "session") return !scoped;
    if (a === "serverAdmin") return admin;
    const role = topRole();
    return role !== null && roleAtLeast(role, a.workspace);
  });
}
