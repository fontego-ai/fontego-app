#!/usr/bin/env bun
// fontego-server: run and administer the server. Every command works without questions, so an agent can drive it.

import { ROLES, TagList, type Role } from "@fontego/core";
import { loadConfig, VERSION } from "./config.ts";
import { ApiError } from "./errors.ts";
import { runDoctor, doctorText } from "./install/doctor.ts";
import { initText, mergePlans, planFromConfig, runInit, type InitPlan } from "./install/init.ts";
import { buildContext, startServer } from "./server.ts";
import { createWorkspace, sourceFrom } from "./workspaces/import.ts";
import { listTemplates, templateInfo } from "./workspaces/templates.ts";

const HELP = `fontego-server ${VERSION}

Usage: fontego-server <command> [options]

  serve                                   Run the server (FONTEGO_HOST, FONTEGO_PORT, FONTEGO_DATA_DIR, FONTEGO_CONFIG)
  init EMAIL [options]                    First run, without questions: the server admin and a link to set their
                                          password, the visible name and the first workspace. Each option can go in
                                          [init] of the config file instead; running it again changes nothing that is there
      --admin-name NAME                   The admin's name
      --display-name NAME                 The name the web app shows (an admin can change it later)
      --token                             Also a token for the CLI, shown once
      --workspace SLUG                    The first workspace, with the admin as its admin, filled from one of:
        (nothing)                           empty
        --template NAME                     a template (fontego-server templates)
        --from PATH                         a folder or a .zip on this machine
        --git URL|PATH [--branch B]         a Git repository, with its history (--no-history: only its last version)
      --workspace-name NAME, --workspace-description TEXT, --workspace-category C
      --workspace-icon ICON, --workspace-tags "TAG, TAG"   (left out: the template's; ICON none for no icon)
  admin-link EMAIL                        A link to set someone's password, for when nobody can sign in or there is
                                          no mail (it resets the password of an account that has one)
  user add EMAIL [--name NAME] [--admin]  Create an account without a password (to invite people: fontego admin users invite)
  user list
  token create EMAIL [--label L] [--agent]  Print a new token for that person (or for their agent)
  token list EMAIL
  token revoke ID
  workspace create SLUG [--name N] [--description D] [--category C] [--icon ICON] [--tags "TAG, TAG"]
                   [--owner EMAIL] [--template NAME | --from PATH | --git URL|PATH [--branch B] [--no-history]]
                                          The owner (default: the first server admin) becomes its admin.
                                          A creation of SLUG that was interrupted starts afresh
  workspace list
  templates                               The templates a workspace can start from, with what each brings
  member set SLUG EMAIL ROLE              ROLE: ${ROLES.join(" | ")}
  member remove SLUG EMAIL
  doctor [--mail-to EMAIL] [--strict]     What works and what production still needs: git, the data folder and its
                                          permissions, the admin, the public URL and its HTTPS, mail, backups.
                                          Exits 1 if something fails (--strict: or needs attention)

Add --json to get machine-readable output.`;

const BOOLEAN_FLAGS = ["admin", "agent", "json", "token", "no-history", "strict", "help"];

interface Args {
  positional: string[];
  flags: Record<string, string | true>;
}

function parse(argv: string[]): Args {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && !BOOLEAN_FLAGS.includes(key)) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

async function main() {
  const { positional, flags } = parse(process.argv.slice(2));
  const [cmd, sub, ...rest] = positional;
  const asJson = flags.json === true;
  const out = (data: unknown, text: string) => console.log(asJson ? JSON.stringify(data, null, 2) : text);
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  // Tags given as text split by commas, written as they are kept
  const tagsOption = (k: string) => {
    const v = str(k);
    if (v === undefined) return undefined;
    const r = TagList.safeParse(v);
    if (!r.success) throw new ApiError(400, "invalid_tags", `--${k}: ${r.error.issues[0]!.message}.`, "Tags are words of letters and digits joined by dashes, split by commas: clients, q4-planning.");
    return r.data;
  };
  // Where a new workspace's files come from: --template, --from (a folder or a zip), or --git.
  const sourceOptions = () => ({
    template: str("template"),
    from: str("from"),
    git: str("git"),
    branch: str("branch"),
    history: flags["no-history"] === true ? false : undefined,
  });

  if (!cmd || cmd === "help" || flags.help) return console.log(HELP);
  if (cmd === "version" || flags.version) return console.log(VERSION);

  const config = loadConfig();

  if (cmd === "doctor") {
    const report = await runDoctor(config, { mailTo: str("mail-to") });
    out(report, doctorText(report));
    if (!report.ok || (flags.strict === true && !report.ready)) process.exit(1);
    return;
  }

  const ctx = buildContext(config);

  if (cmd === "serve") {
    const server = startServer(ctx);
    console.log(`fontego-server ${VERSION} listening on http://${server.hostname}:${server.port} (data: ${config.dataDir})`);
    if (ctx.users.count() === 0) console.log("No users yet. Create the admin with: fontego-server init EMAIL");
    const problem = ctx.settings.mail.problem();
    if (problem) console.warn(`Mail: ${problem}. Until then, messages wait in fontego admin mail outbox.`);
    return;
  }

  if (cmd === "init") {
    const options: InitPlan = {
      admin: sub,
      adminName: str("admin-name") ?? str("name"),
      displayName: str("display-name"),
      token: flags.token === true ? true : undefined,
      workspace: str("workspace")
        ? {
            slug: str("workspace")!,
            name: str("workspace-name"),
            description: str("workspace-description"),
            category: str("workspace-category"),
            icon: str("workspace-icon"),
            tags: str("workspace-tags"),
            ...sourceOptions(),
          }
        : undefined,
    };
    const report = await runInit(ctx, mergePlans(options, planFromConfig(config.init)));
    return out(report, initText(report));
  }

  if (cmd === "admin-link") {
    const email = sub ?? fail("admin-link EMAIL");
    if (!ctx.users.byEmail(email)) fail(`no user ${email}`);
    const { purpose, link, expiresAt } = ctx.accounts.manualLink(email);
    return out(
      { email, purpose, link, expiresAt },
      `${purpose === "setup" ? "Set up" : "Reset"} the password of ${email} with this link (it works once, until ${expiresAt.slice(0, 16).replace("T", " ")} UTC):\n  ${link}`,
    );
  }

  if (cmd === "user" && sub === "add") {
    const email = rest[0] ?? fail("user add EMAIL");
    const u = ctx.users.create(email, str("name") ?? "", flags.admin === true);
    return out({ id: u.id, email: u.email, isAdmin: u.is_admin === 1 }, `User ${u.email} created.`);
  }
  if (cmd === "user" && sub === "list") {
    const users = ctx.users.list();
    return out(users, users.map((u) => `${u.email}${u.is_admin ? " (admin)" : ""}${u.name ? ` · ${u.name}` : ""}`).join("\n") || "(no users)");
  }

  if (cmd === "token" && sub === "create") {
    const user = ctx.users.byEmail(rest[0] ?? fail("token create EMAIL")) ?? fail(`no user ${rest[0]}`);
    const kind = flags.agent === true ? "agent" : "person";
    const t = ctx.tokens.create(user.id, str("label") ?? "", kind);
    return out({ id: t.id, token: t.token, kind }, `Token for ${user.email} (${kind}), shown once:\n  ${t.token}`);
  }
  if (cmd === "token" && sub === "list") {
    const user = ctx.users.byEmail(rest[0] ?? fail("token list EMAIL")) ?? fail(`no user ${rest[0]}`);
    const tokens = ctx.tokens.list(user.id);
    return out(tokens, tokens.map((t) => `${t.id}  ${t.kind}  ${t.label || "-"}  ${t.revoked_at ? "revoked" : `last used ${t.last_used_at ?? "never"}`}`).join("\n") || "(no tokens)");
  }
  if (cmd === "token" && sub === "revoke") {
    const id = Number(rest[0] ?? fail("token revoke ID"));
    ctx.tokens.revoke(id);
    return out({ revoked: id }, `Token ${id} revoked.`);
  }

  if (cmd === "workspace" && sub === "create") {
    const slug = rest[0] ?? fail("workspace create SLUG");
    const ownerEmail = str("owner");
    const owner = ownerEmail ? (ctx.users.byEmail(ownerEmail) ?? fail(`no user ${ownerEmail}`)) : (ctx.users.list().find((u) => u.is_admin) ?? fail("no server admin yet: run fontego-server init EMAIL, or pass --owner EMAIL"));
    const { row, imported } = await createWorkspace(
      ctx,
      slug,
      { name: str("name"), description: str("description"), category: str("category"), icon: str("icon"), tags: tagsOption("tags") },
      sourceFrom(sourceOptions()),
      { user: { id: owner.id, name: owner.name, email: owner.email }, by: null, client: "fontego-server", agent: null },
    );
    return out(
      { slug: row.slug, name: row.name, category: row.category, owner: owner.email, imported },
      [`Workspace ${row.slug} created; ${owner.email} is its admin.`, imported.summary, ...imported.skipped.map((s) => `  left out ${s.path}: ${s.message}`)].join("\n"),
    );
  }
  if (cmd === "templates") {
    const list = listTemplates(config).map(templateInfo);
    const brings = (t: (typeof list)[number]) =>
      t.problem ? `  can't be used: ${t.problem}` : [t.icon ? `icon ${t.icon}` : "", t.tags.length ? `tags ${t.tags.join(", ")}` : "", t.folders ? `${t.folders} folder line${t.folders === 1 ? "" : "s"}` : ""].filter(Boolean).map((x) => `  ${x}`).join("");
    return out({ templates: list }, list.map((t) => `${t.name}  (${t.from})  ${t.description}${brings(t)}`).join("\n") || "(no templates)");
  }
  if (cmd === "workspace" && sub === "list") {
    const rows = [...ctx.workspaces.listAll(), ...ctx.workspaces.unfinished()];
    const state = (w: (typeof rows)[number]) =>
      "running" in w ? (w.running ? "  (being created)" : "  (creation interrupted: create it again, or delete it)") : w.archived ? "  (archived)" : "";
    return out(rows, rows.map((w) => `${w.slug}${w.category ? `  [${w.category}]` : ""}  ${w.name}${state(w)}`).join("\n") || "(no workspaces)");
  }

  if (cmd === "member" && (sub === "set" || sub === "remove")) {
    const [slug, email, role] = rest;
    const ws = ctx.workspaces.get(slug ?? fail("member set SLUG EMAIL ROLE")) ?? fail(`no workspace ${slug}`);
    const u = ctx.users.byEmail(email ?? fail("missing EMAIL")) ?? fail(`no user ${email}`);
    if (sub === "remove") {
      ctx.workspaces.removeMember(ws.id, u.id);
      return out({ removed: email }, `${email} removed from ${slug}.`);
    }
    if (!role || !ROLES.includes(role as Role)) fail(`ROLE must be one of ${ROLES.join(", ")}`);
    ctx.workspaces.setMember(ws.id, u.id, role as Role);
    return out({ workspace: slug, email, role }, `${email} is ${role} in ${slug}.`);
  }

  fail(`unknown command. Run: fontego-server help`);
}

main().catch((e) => {
  // Errors say what to do next, as the API's do: with --json as {"error": {code, message, hint}}.
  if (process.argv.includes("--json")) {
    const err = e instanceof ApiError ? { code: e.code, message: e.message, ...(e.hint ? { hint: e.hint } : {}) } : { code: "failed", message: (e as Error).message };
    console.log(JSON.stringify({ error: err }, null, 2));
    process.exit(1);
  }
  fail(`${(e as Error).message}${e instanceof ApiError && e.hint ? `\n${e.hint}` : ""}`);
});
