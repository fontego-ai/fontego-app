#!/usr/bin/env bun
// fontego-server: run and administer the server. Every command works without questions, so an agent can drive it.

import { CreateTokenBody, ROLES, TagList, type Role } from "@fontego/core";
import { backup, backupText } from "./backup/backup.ts";
import { restore, restoreText } from "./backup/restore.ts";
import { loadConfig, VERSION } from "./config.ts";
import { ApiError } from "./errors.ts";
import { runDoctor, doctorText } from "./install/doctor.ts";
import { firstRunAtStart, firstRunText, initText, mailSetupLink, mergePlans, planFromConfig, runInit, type InitPlan } from "./install/init.ts";
import { buildContext, closeDataDir, startServer } from "./server.ts";
import { packAsAsked, packDetail } from "./storage/upkeep.ts";
import { createWorkspace, sourceFrom } from "./workspaces/import.ts";
import { listTemplates, templateInfo } from "./workspaces/templates.ts";

const HELP = `fontego-server ${VERSION}

Usage: fontego-server <command> [options]

  serve                                   Run the server (FONTEGO_HOST, FONTEGO_PORT, FONTEGO_DATA_DIR, FONTEGO_CONFIG).
                                          With FONTEGO_INIT_ADMIN (or admin in [init]) it does the first run as it
                                          starts, as init does, while that admin hasn't chosen a password: the link to
                                          choose it goes to its log (for an hour, until the next start), and by mail
  init EMAIL [options]                    First run, without questions: the server admin and a link to set their
                                          password, the visible name and the first workspace. Each option can go in
                                          [init] of the config file or a FONTEGO_INIT_* variable instead; running it
                                          again changes nothing that is there
      --admin-name NAME                   The admin's name
      --display-name NAME                 The name the web app shows (an admin can change it later)
      --token                             Also a token for scripts, shown once: every workspace of the admin, reading
                                          and writing, for 90 days. It can't administer: for that, fontego login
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
  token create EMAIL [--name N] [--workspaces A,B | --all] [--write] [--days N]
                                          A token for that person, shown once, with the rules of their own: it ends
                                          (default 90 days, at most 365), reaches their workspaces (default all of
                                          them) and only reads unless --write
  token list EMAIL                        Their tokens that still work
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
                                          permissions, the admin, the repositories, the public URL and its HTTPS,
                                          mail, backups. Exits 1 if something fails (--strict: or needs attention)
  repack [SLUG...] [--full]               Pack workspaces' repositories now, one after another (every one when none
                                          is named): what writes left loose, or with --full each one whole again.
                                          The server does it by itself; this works with it running or stopped, and
                                          writes go on meanwhile. Exits 1 if one couldn't be packed
  backup DIR [--stamp] [--keep N]         A whole backup, while the server runs, into DIR (new or empty; it is written
                                          as DIR.partial and renamed when done): the database, then every workspace's
                                          repository as a Git bundle, then manifest.json. Never the config or secrets.
                                          --stamp touches the file [backups] stamp names, which doctor checks;
                                          --keep N keeps the N newest backups in DIR's folder and removes the others
  restore DIR [--database]                A backup back, with the server stopped: all of it into an empty data
                                          folder; or, with --database, only the database (the one there is set aside
                                          as gate.db.before-restore-DATE), if every repository is as the backup has it

Add --json to get machine-readable output.`;

const BOOLEAN_FLAGS = ["admin", "all", "write", "json", "token", "no-history", "strict", "help", "full", "stamp", "database"];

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

  // Backups never build the server: they don't open the database to change it, and restore runs with no server
  if (cmd === "backup") {
    const keep = str("keep");
    if (flags.keep === true) fail("--keep needs a number: how many backups to keep");
    const report = await backup(config, sub ?? fail("backup DIR: the folder to write the backup to (new or empty)"), {
      stamp: flags.stamp === true,
      keep: keep === undefined ? undefined : Number(keep),
    });
    return out(report, backupText(report));
  }
  if (cmd === "restore") {
    const report = await restore(config, sub ?? fail("restore DIR: the folder of a backup (it has a manifest.json)"), { database: flags.database === true });
    return out(report, restoreText(report));
  }

  const ctx = buildContext(config);

  if (cmd === "serve") {
    const closed = closeDataDir(config.dataDir);
    if (closed) console.log(closed);
    // The first run, when the config names the admin (FONTEGO_INIT_ADMIN): before listening, so a plan that can't be
    // done stops the server with the reason, and the link is in the log before anyone can reach the server.
    const first = await firstRunAtStart(ctx);
    const said = firstRunText(first);
    if (said) console.log(said);
    const server = startServer(ctx);
    console.log(`fontego-server ${VERSION} listening on http://${server.hostname}:${server.port} (data: ${config.dataDir})`);
    if (ctx.users.count() === 0) console.log("No users yet. Name the admin with FONTEGO_INIT_ADMIN=EMAIL and start the server again, or run: fontego-server init EMAIL");
    else if (first.status === "off" && !ctx.users.anyPassword()) console.log("Nobody has chosen a password yet. A new link for the admin: fontego-server admin-link EMAIL");
    const problem = ctx.settings.mail.problem();
    if (problem) console.warn(`Mail: ${problem}. Until then, messages wait in fontego admin mail outbox.`);
    // The link by mail too, once the server listens: a slow mail server never holds the start back
    if (first.status === "ran") {
      const sent = await mailSetupLink(ctx, first.report, true);
      if (sent) console.log(sent.status === "sent" ? `First run: the link went to ${first.report.admin.email} by mail too.` : `First run: the link couldn't go by mail (${sent.reason}); it is only in this log.`);
    }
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
    const mail = await mailSetupLink(ctx, report, false);
    if (mail) report.mail = mail;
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
    // The rules of the API's (CreateTokenBody); on the server's own machine, all of their workspaces unless it says
    for (const k of ["workspaces", "days", "name"]) if (flags[k] === true) fail(`--${k} needs a value`);
    const days = str("days");
    // Every workspace of theirs when neither says; both is refused, as in the API
    const some = str("workspaces");
    const parsed = CreateTokenBody.safeParse({
      name: str("name") ?? "made with fontego-server",
      ...(some !== undefined ? { workspaces: some } : {}),
      ...(flags.all === true || some === undefined ? { all: true } : {}),
      access: flags.write === true ? "write" : "read",
      ...(days !== undefined ? { expiresInDays: Number(days) } : {}),
    });
    if (!parsed.success) fail(`${parsed.error.issues[0]!.path.join(".")}: ${parsed.error.issues[0]!.message}`);
    const t = ctx.tokens.issue(user.id, parsed.data, null);
    const reach = `${t.scope.access === "write" ? "reads and writes" : "only reads"} in ${t.scope.workspaces === "all" ? "all their workspaces" : t.scope.workspaces.join(", ")}`;
    return out(t, `Token ${t.id} "${t.name}" for ${user.email}, shown once. It ${reach} until ${t.expiresAt.slice(0, 10)}:\n  ${t.token}`);
  }
  if (cmd === "token" && sub === "list") {
    const user = ctx.users.byEmail(rest[0] ?? fail("token list EMAIL")) ?? fail(`no user ${rest[0]}`);
    const tokens = ctx.tokens.list(user.id).map(({ user: _, ...t }) => t);
    const line = (t: (typeof tokens)[number]) =>
      `${t.id}  ${t.name}  ${t.hint ?? "-"}  ${t.scope.workspaces === "all" ? "all" : t.scope.workspaces.join(",")}  ${t.scope.access}  ends ${t.expiresAt.slice(0, 10)}  last used ${t.lastUsedAt?.slice(0, 16).replace("T", " ") ?? "never"}`;
    return out(tokens, tokens.map(line).join("\n") || "(no tokens that still work)");
  }
  if (cmd === "token" && sub === "revoke") {
    const id = ctx.tokens.revoke(rest[0] ?? fail("token revoke ID"));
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

  if (cmd === "repack") {
    // Every workspace, or the ones named: each packed as asked, one after another, saying how as each one ends
    const all = ctx.workspaces.listAll().map((w) => w.slug);
    const named = [sub, ...rest].filter((s): s is string => !!s);
    const unknown = named.find((slug) => !all.includes(slug));
    if (unknown) throw new ApiError(404, "not_found", `No workspace "${unknown}".`, "List them with fontego-server workspace list.");
    const how = flags.full === true ? "full" : "now";
    const results: Array<{ workspace: string; packs: Array<{ mode: string; status: string; seconds: number; detail: string }> }> = [];
    for (const slug of named.length ? named : all) {
      const { attempts } = await packAsAsked(ctx.repos, slug, how);
      const packs = attempts.map(({ mode, outcome }) => ({ mode, status: outcome.status, seconds: outcome.status === "packed" ? outcome.seconds : 0, detail: packDetail(outcome) }));
      results.push({ workspace: slug, packs });
      if (!asJson) {
        if (!packs.length) console.log(`${slug}: nothing loose to pack`);
        for (const p of packs) console.log(`${slug}: ${p.mode} pack${p.status === "packed" ? `, ${p.detail} (${p.seconds} s)` : ` not done: ${p.detail}`}`);
      }
    }
    if (asJson) console.log(JSON.stringify({ repacked: results }, null, 2));
    else if (!results.length) console.log("(no workspaces)");
    if (results.some((r) => r.packs.some((p) => p.status !== "packed"))) process.exit(1);
    return;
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
