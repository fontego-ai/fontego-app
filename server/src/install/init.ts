// `fontego-server init`: the first run, without questions, so an agent can install Fontego from start to finish.
// What lives in the database comes from here: the server admin, the visible name to start with, and the first
// workspace. What the server needs before it starts (address, public URL, storage, identity, data folder) is the
// config's (config.ts), and init reports it.
//
// Each value comes from an option, else from the [init] table of the config file, so one file can describe a whole
// install. Running it again does nothing odd: an admin that exists stays (with a new link while they have no
// password), the name is set to the same value, and a workspace that exists is left as it is.

import { TagList, WORKSPACE_SLUG, type WorkspaceImport, type WorkspaceInfo } from "@fontego/core";
import type { Context } from "../context.ts";
import { ApiError } from "../errors.ts";
import { checkIcon } from "../workspaces/icons.ts";
import { createWorkspace, sourceFrom, type ImportSource } from "../workspaces/import.ts";
import { findTemplate } from "../workspaces/templates.ts";
import { workspaceInfo } from "../workspaces/workspaces.ts";

export interface InitPlan {
  admin?: string;
  adminName?: string;
  displayName?: string;
  /**
   * Also a token, shown once, when the admin is created: for scripts and CI (every workspace of the admin, reading and
   * writing, for the default days). It can't administer: that takes signing in (fontego login).
   */
  token?: boolean;
  workspace?: WorkspacePlan;
}

export interface WorkspacePlan {
  slug: string;
  name?: string;
  description?: string;
  category?: string;
  template?: string;
  /** A folder or a .zip on this machine */
  from?: string;
  /** A Git URL, or a repository on this machine */
  git?: string;
  branch?: string;
  history?: boolean;
  /** One of fontego workspace icons, or none; left out, the template's */
  icon?: string;
  /** A list, or text split by commas; left out, the template's */
  tags?: string[] | string;
}

export interface InitReport {
  admin: { id: number; email: string; created: boolean; hasPassword: boolean };
  /** A link to set the admin's password, while they have none */
  setupLink?: string;
  expiresAt?: string;
  token?: string;
  /** When that token stops working */
  tokenExpiresAt?: string;
  displayName: { value: string; from: string };
  publicUrl: string;
  storage: string;
  identity: string;
  workspace?: WorkspaceInfo & { created: boolean; imported?: WorkspaceImport };
  /** Things to know: a value the config pins, a token not made again */
  notes: string[];
  next: string[];
}

const PLAN_KEYS = ["admin", "adminName", "displayName", "token", "workspace"];
const WORKSPACE_KEYS = ["slug", "name", "description", "category", "template", "from", "git", "branch", "history", "icon", "tags"];

/** The [init] table of the config file, checked: a key it doesn't know is a typo worth stopping for. */
export function planFromConfig(table: Record<string, unknown>): InitPlan {
  const unknown = Object.keys(table).filter((k) => !PLAN_KEYS.includes(k));
  const ws = table.workspace as Record<string, unknown> | undefined;
  if (ws && typeof ws === "object") unknown.push(...Object.keys(ws).filter((k) => !WORKSPACE_KEYS.includes(k)).map((k) => `workspace.${k}`));
  if (unknown.length) throw new Error(`Unknown key${unknown.length > 1 ? "s" : ""} in [init] of the config file: ${unknown.join(", ")}.`);
  const str = (o: Record<string, unknown> | undefined, k: string) => (o && o[k] !== undefined ? String(o[k]) : undefined);
  return {
    admin: str(table, "admin"),
    adminName: str(table, "adminName"),
    displayName: str(table, "displayName"),
    token: table.token === true ? true : undefined,
    workspace: ws
      ? {
          slug: str(ws, "slug") ?? "",
          name: str(ws, "name"),
          description: str(ws, "description"),
          category: str(ws, "category"),
          template: str(ws, "template"),
          from: str(ws, "from"),
          git: str(ws, "git"),
          branch: str(ws, "branch"),
          history: ws.history === undefined ? undefined : ws.history !== false,
          icon: str(ws, "icon"),
          tags: Array.isArray(ws.tags) ? ws.tags.map(String) : str(ws, "tags"),
        }
      : undefined,
  };
}

/** Options win over the file, field by field; a workspace in the options replaces the file's. */
export function mergePlans(options: InitPlan, file: InitPlan): InitPlan {
  const out: InitPlan = { ...file };
  for (const [k, v] of Object.entries(options)) if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return out;
}

export async function runInit(ctx: Context, plan: InitPlan): Promise<InitReport> {
  const config = ctx.config;
  const notes: string[] = [];
  const email = plan.admin?.trim();
  if (!email) throw new ApiError(400, "missing_admin", "init needs the admin's address.", "fontego-server init EMAIL, or admin = \"...\" in [init] of the config file.");

  // Check the workspace before writing anything, so a typo stops it all.
  let source: ImportSource | null = null;
  if (plan.workspace) {
    if (!WORKSPACE_SLUG.test(plan.workspace.slug)) {
      throw new ApiError(400, "invalid_slug", `"${plan.workspace.slug}" is not a workspace id.`, "Lowercase letters, digits and dashes, starting with a letter or a digit.");
    }
    source = sourceFrom(plan.workspace);
    // A template that isn't there or whose file is wrong stops init here, before the admin and the token are made
    if (source.kind === "template" && !ctx.workspaces.get(plan.workspace.slug)) findTemplate(ctx.config, source.name);
    if (plan.workspace.icon !== undefined) checkIcon(plan.workspace.icon);
    if (plan.workspace.tags !== undefined) {
      const tags = TagList.safeParse(plan.workspace.tags);
      if (!tags.success) throw new ApiError(400, "invalid_tags", `The workspace's tags: ${tags.error.issues[0]!.message}.`, "Tags are words of letters and digits joined by dashes, split by commas: clients, q4-planning.");
      plan = { ...plan, workspace: { ...plan.workspace, tags: tags.data } };
    }
  }

  // The admin.
  let user = ctx.users.byEmail(email);
  let created = false;
  if (!user) {
    if (ctx.users.count() > 0) {
      throw new ApiError(409, "initialized", "This server already has users.", "Invite people with `fontego admin users invite`, or get a link with `fontego-server admin-link EMAIL`.");
    }
    user = ctx.users.create(email, plan.adminName ?? "", true);
    created = true;
  } else if (!user.is_admin) {
    throw new ApiError(409, "not_admin", `${email} has an account here but isn't a server admin.`, "Make them one with `fontego admin users grant-admin`, or run init with an admin's address.");
  }
  // While the admin has no password, each run gives a link: the one printed before can't be shown again (only its hash
  // is kept), so a new one takes its place.
  const link = user.password_hash ? null : ctx.accounts.manualLink(user.email);
  if (link && !created) notes.push(`A new link to choose ${email}'s password: the one printed before no longer works.`);
  let token: { token: string; expiresAt: string } | undefined;
  if (plan.token) {
    if (created) token = ctx.tokens.issue(user.id, { name: "made by fontego-server init", all: true, access: "write" }, null);
    else notes.push(`No new token: ${email} was already the admin. Make one with fontego-server token create ${email}.`);
  }

  // The visible name: the value to start with, which an admin can change later, unless the config pins it.
  if (plan.displayName !== undefined) {
    const pin = ctx.settings.pinnedBy("displayName");
    if (pin) notes.push(`The visible name is pinned by ${pin.by} in the ${pin.from === "env" ? "environment" : "config file"}; --display-name was left aside.`);
    else ctx.settings.set("displayName", plan.displayName, user.id);
  }
  const nameEntry = ctx.settings.describe("displayName");

  // The first workspace.
  let workspace: InitReport["workspace"];
  if (plan.workspace && source) {
    const existing = ctx.workspaces.get(plan.workspace.slug);
    if (existing) {
      workspace = { ...(await workspaceInfo(ctx, existing, "admin")), created: false };
      notes.push(`Workspace ${existing.slug} already exists; it was left as it is.`);
    } else {
      const { tags, ...fields } = plan.workspace;
      const { row, imported } = await createWorkspace(ctx, plan.workspace.slug, { ...fields, tags: tags as string[] | undefined }, source, {
        user: { id: user.id, name: user.name, email: user.email },
        by: null,
        client: "fontego-server",
        agent: null,
      });
      workspace = { ...(await workspaceInfo(ctx, row, "admin")), created: true, imported };
    }
  }

  const url = config.publicUrl.replace(/\/+$/, "");
  const next = [
    ...(link ? [`Open the link above to choose ${email}'s password.`] : []),
    `On your machine: fontego login ${url} (it opens the browser, or shows a code to type in one)`,
    ...(token ? [`In scripts and CI: FONTEGO_URL=${url} FONTEGO_TOKEN=<the token above> fontego ...`] : []),
    ...(workspace ? [`Then: fontego clone ${workspace.slug}`] : [`Then: fontego workspace create SLUG --template demo`]),
    "Check what production still needs: fontego-server doctor",
  ];
  return {
    admin: { id: user.id, email: user.email, created, hasPassword: !!user.password_hash },
    ...(link ? { setupLink: link.link, expiresAt: link.expiresAt } : {}),
    ...(token ? { token: token.token, tokenExpiresAt: token.expiresAt } : {}),
    displayName: { value: String(nameEntry.value), from: nameEntry.source },
    publicUrl: config.publicUrl,
    storage: ctx.repos.kind,
    identity: ctx.identity.kind,
    ...(workspace ? { workspace } : {}),
    notes,
    next,
  };
}

/** The report for people. */
export function initText(r: InitReport): string {
  const lines: string[] = [];
  lines.push(r.admin.created ? `Admin ${r.admin.email} created.` : `${r.admin.email} is already the admin.`);
  if (r.setupLink) lines.push(`Open this link to choose the password (it works once, until ${r.expiresAt!.slice(0, 16).replace("T", " ")} UTC):`, `  ${r.setupLink}`);
  if (r.token) {
    lines.push(
      "",
      `Token for scripts and CI (shown once, store it now). It reads and writes in every workspace of the admin until ${r.tokenExpiresAt!.slice(0, 10)}, and can't administer: for that, sign in with fontego login.`,
      `  ${r.token}`,
    );
  }
  lines.push("", `Name: ${r.displayName.value} (${r.displayName.from}) · public URL: ${r.publicUrl} · storage: ${r.storage} · identity: ${r.identity}`);
  if (r.workspace) {
    const w = r.workspace;
    lines.push(w.created ? `Workspace ${w.slug} created: ${w.imported?.summary ?? ""}` : `Workspace ${w.slug} already there.`);
    for (const s of w.imported?.skipped ?? []) lines.push(`  left out ${s.path}: ${s.message}`);
  }
  for (const n of r.notes) lines.push(`Note: ${n}`);
  lines.push("", "Next:", ...r.next.map((n) => `  ${n}`));
  return lines.join("\n");
}
