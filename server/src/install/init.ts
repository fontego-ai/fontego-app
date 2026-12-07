// The first run, without questions, so an agent can install Fontego from start to finish: `fontego-server init`, or
// the server itself when it starts (firstRunAtStart), for the platforms that install an app in one click and give no
// terminal. What lives in the database comes from here: the server admin, the visible name to start with, and the
// first workspace. What the server needs before it starts (address, public URL, storage, identity, data folder) is
// the config's (config.ts), and init reports it.
//
// Each value comes from an option, else from a FONTEGO_INIT_* variable, else from the [init] table of the config
// file, so one file (or the variables alone) can describe a whole install. Running it again does nothing odd: an admin
// that exists stays (with a new link while they have no password), the name is set to the same value, and a workspace
// that exists is left as it is.

import { TagList, WORKSPACE_SLUG, type Delivery, type WorkspaceImport, type WorkspaceInfo } from "@fontego/core";
import type { Users } from "../accounts/users.ts";
import type { Context } from "../context.ts";
import { ApiError } from "../errors.ts";
import { firstAdminMail } from "../mail/messages.ts";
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
  /** The same link by mail, when the server has mail (`fontego-server init`; at start it goes once the server listens) */
  mail?: Delivery;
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

/**
 * How long the link of the first run at start works: an hour, as a link to reset a password, and not the day of one
 * printed in a terminal by `fontego-server init`. The server's log is read by more people than a terminal (whoever
 * the platform shows it to, wherever it is shipped) and kept longer; and a new start makes a new one anyway.
 */
export const LINK_SECONDS_AT_START = 3600;

export async function runInit(ctx: Context, plan: InitPlan, opts: { linkSeconds?: number } = {}): Promise<InitReport> {
  const config = ctx.config;
  const notes: string[] = [];
  const email = plan.admin?.trim();
  if (!email) throw new ApiError(400, "missing_admin", "init needs the admin's address.", "fontego-server init EMAIL, FONTEGO_INIT_ADMIN, or admin = \"...\" in [init] of the config file.");

  // Check the workspace before writing anything, so a typo stops it all.
  let source: ImportSource | null = null;
  if (plan.workspace) {
    if (!plan.workspace.slug) {
      throw new ApiError(400, "missing_slug", "The first workspace has no id.", "Give it one: --workspace SLUG, FONTEGO_INIT_WORKSPACE, or slug in [init.workspace] of the config file.");
    }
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

  // The link and the token last, once everything else is there: a workspace that fails stops init before either is
  // made, so none is lost unseen, and running it again gives them.
  // While the admin has no password, each run gives a link: the one printed before can't be shown again (only its hash
  // is kept), so a new one takes its place.
  const link = user.password_hash ? null : ctx.accounts.manualLink(user.email, opts.linkSeconds);
  if (link && !created) notes.push(`A new link to choose ${email}'s password: the one printed before no longer works.`);
  let token: { token: string; expiresAt: string } | undefined;
  if (plan.token) {
    if (created) token = ctx.tokens.issue(user.id, { name: "made by fontego-server init", all: true, access: "write" }, null);
    else notes.push(`No new token: ${email} was already the admin. Make one with fontego-server token create ${email}.`);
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

/**
 * The link of a first run, by mail too, when the server has mail: to the admin's own address, as an invitation goes.
 * Never held for an admin to pass on (`hold: false`): until this admin signs in, nobody could, and the outbox would
 * only keep the link in the database. Null without SMTP.
 */
export async function mailSetupLink(ctx: Context, report: InitReport, atStart: boolean): Promise<Delivery | null> {
  if (!report.setupLink || !ctx.settings.mail.current()) return null;
  const message = firstAdminMail({ instance: ctx.settings.displayName(), url: ctx.config.publicUrl, to: report.admin.email, link: report.setupLink, expiresAt: report.expiresAt!, atStart });
  return ctx.mailer.send(message, { hold: false });
}

/** What the server's first run at start did: nothing to do, done before, not for this server, or ran now. */
export type FirstRunAtStart =
  /** The config names no admin */
  | { status: "off" }
  /** They chose a password: there is nothing left to do, and the variable can go */
  | { status: "done"; admin: string }
  /** The server was set up otherwise: it says why and what to do */
  | { status: "skipped"; admin: string; reason: string; hint: string }
  | { status: "ran"; report: InitReport };

/**
 * Whether the first run at start would run for the admin the config names: only while the server waits for its first
 * admin, that is, while nobody has chosen a password, and that admin is the one (or there is no account at all). A
 * server in use is never touched: an admin invited there who hasn't accepted would otherwise lose their invitation to a
 * link in the log at every start. Doctor asks the same, without running anything.
 */
export function firstRunWould(users: Users, admin: string): "run" | Exclude<FirstRunAtStart, { status: "off" | "ran" }> {
  const user = users.byEmail(admin);
  if (user && !user.is_admin) {
    return { status: "skipped", admin, reason: `${admin} has an account here but isn't a server admin`, hint: `A server admin makes them one (fontego admin users grant-admin ${admin}), or take FONTEGO_INIT_ADMIN out.` };
  }
  if (user?.disabled) return { status: "skipped", admin, reason: `${admin} is disabled`, hint: `Another server admin enables it (fontego admin users enable ${admin}), or take FONTEGO_INIT_ADMIN out.` };
  if (user?.password_hash) return { status: "done", admin };
  if (users.anyPassword()) {
    return {
      status: "skipped",
      admin,
      reason: "this server is in use: others have chosen their password",
      hint: user
        ? `A server admin sends ${admin} a new invitation (fontego admin users resend ${admin}), and take FONTEGO_INIT_ADMIN out.`
        : `A server admin invites ${admin} (fontego admin users invite ${admin} --admin), and take FONTEGO_INIT_ADMIN out.`,
    };
  }
  if (!user && users.count() > 0) {
    return {
      status: "skipped",
      admin,
      reason: "another address is already this server's first admin, and hasn't chosen a password yet",
      hint: "If FONTEGO_INIT_ADMIN had a typo, a server that holds nothing yet can start over with an empty data folder; or fontego-server admin-link EMAIL gives that admin a new link.",
    };
  }
  return "run";
}

/**
 * What `fontego-server serve` does before it listens, when the config names the first admin (FONTEGO_INIT_ADMIN, or
 * admin in [init]): the first run, as init does it, but only while the server waits for that admin (firstRunWould).
 * So the variable can stay set for good:
 *
 * - Every start before the password is chosen runs it again: what is there stays, a workspace that failed is tried
 *   again, and a new link replaces the one before. The newest log always holds the one link that works, also after
 *   the platform made the container again (which loses its log), and starting the server again is how to get a new
 *   one without a terminal. It works for an hour (LINK_SECONDS_AT_START), once, and none is left once the password
 *   is chosen.
 * - Once it is chosen, nothing: no link, and a workspace deleted since never comes back.
 * - A token is never made here: it would be printed in the log, for whoever reads it, for 90 days.
 * - A plan that can't be done (a template that isn't there, a Git URL that fails) stops the server with the reason,
 *   as a wrong config value does, and the next start tries again.
 */
export async function firstRunAtStart(ctx: Context): Promise<FirstRunAtStart> {
  const plan = planFromConfig(ctx.config.init);
  const admin = plan.admin?.trim();
  if (!admin) return { status: "off" };
  const would = firstRunWould(ctx.users, admin);
  if (would !== "run") return would;
  const notes: string[] = [];
  if (plan.token) notes.push("token in [init] was left aside: the server never prints a token in its log. Make one in the web app (Your account), or with fontego-server token create.");
  try {
    const report = await runInit(ctx, { ...plan, admin, token: undefined }, { linkSeconds: LINK_SECONDS_AT_START });
    report.notes.unshift(...notes);
    return { status: "ran", report };
  } catch (e) {
    const err = e instanceof ApiError ? e : new ApiError(500, "first_run_failed", (e as Error).message);
    throw new ApiError(
      err.status,
      err.code,
      `The first run (FONTEGO_INIT_* and [init]) failed, so the server didn't start: ${err.message}`,
      `${err.hint ? `${err.hint} ` : ""}Once that is fixed, the next start does it.`,
    );
  }
}

/** What the first run at start says in the server's log. */
export function firstRunText(r: FirstRunAtStart): string | null {
  if (r.status === "off") return null;
  if (r.status === "done") return `First run: done, ${r.admin} chose a password. FONTEGO_INIT_ADMIN, or admin in [init], does nothing now (it can go).`;
  if (r.status === "skipped") return `First run: nothing done, since ${r.reason}. ${r.hint}`;
  return [
    "First run (FONTEGO_INIT_* and [init]), while the admin hasn't chosen a password:",
    initText(r.report),
    "",
    `This link stops working when the server starts again: each start before ${r.report.admin.email} chooses a password prints a new one.`,
  ].join("\n");
}

/** The report for people. */
export function initText(r: InitReport): string {
  const lines: string[] = [];
  lines.push(r.admin.created ? `Admin ${r.admin.email} created.` : `${r.admin.email} is already the admin.`);
  if (r.setupLink) lines.push(`Open this link to choose the password (it works once, until ${r.expiresAt!.slice(0, 16).replace("T", " ")} UTC):`, `  ${r.setupLink}`);
  if (r.mail) lines.push(r.mail.status === "sent" ? `The same link went to ${r.admin.email} by mail.` : `It couldn't go by mail too: ${r.mail.reason}.`);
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
