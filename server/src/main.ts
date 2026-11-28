#!/usr/bin/env bun
// fontego-server: run and administer the server. Every command works without questions, so an agent can drive it.

import { ROLES, type Role } from "@fontego/core";
import { git } from "./git.ts";
import { loadConfig, VERSION } from "./config.ts";
import { buildContext, startServer } from "./server.ts";

const HELP = `fontego-server ${VERSION}

Usage: fontego-server <command> [options]

  serve                                   Run the server (FONTEGO_HOST, FONTEGO_PORT, FONTEGO_DATA_DIR, FONTEGO_CONFIG)
  init EMAIL [--name NAME] [--token]     First run: create the server admin and print a link to set their password
                                          (--token: also a token for the CLI, shown once)
  admin-link EMAIL                        A link to set someone's password, for when nobody can sign in or there is
                                          no mail (it resets the password of an account that has one)
  user add EMAIL [--name NAME] [--admin]  Create an account without a password (to invite people: fontego admin users invite)
  user list
  token create EMAIL [--label L] [--agent]  Print a new token for that person (or for their agent)
  token list EMAIL
  token revoke ID
  workspace create SLUG [--name N] [--description D] [--category C] [--owner EMAIL]
  workspace list
  member set SLUG EMAIL ROLE              ROLE: ${ROLES.join(" | ")}
  member remove SLUG EMAIL
  doctor                                  Check git, the data folder, mail and the settings

Add --json to get machine-readable output.`;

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
      if (next !== undefined && !next.startsWith("--") && !["admin", "agent", "json", "token"].includes(key)) {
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

  if (!cmd || cmd === "help" || flags.help) return console.log(HELP);
  if (cmd === "version" || flags.version) return console.log(VERSION);

  const config = loadConfig();

  if (cmd === "doctor") {
    const checks: Array<{ check: string; ok: boolean; detail: string }> = [];
    try {
      const v = new TextDecoder().decode((await git(["--version"])).stdout).trim();
      const [, major = "0", minor = "0"] = /(\d+)\.(\d+)/.exec(v) ?? [];
      const ok = Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 38);
      checks.push({ check: "git", ok, detail: ok ? v : `${v} (needs 2.38 or newer)` });
    } catch {
      checks.push({ check: "git", ok: false, detail: "git is not installed or not in PATH" });
    }
    try {
      const ctx = buildContext(config);
      checks.push({ check: "data folder", ok: true, detail: config.dataDir });
      const users = ctx.users.count();
      checks.push({ check: "admin", ok: users > 0, detail: users > 0 ? `${users} user(s)` : "no users yet: run fontego-server init EMAIL" });
      const smtp = ctx.settings.mail.current();
      const problem = ctx.settings.mail.problem();
      checks.push({
        check: "mail",
        ok: !problem,
        detail: smtp
          ? `SMTP ${smtp.host}:${smtp.port}${smtp.secure ? " (TLS)" : ""} as ${smtp.from}, from ${ctx.settings.mail.source()}; try it with fontego admin mail test EMAIL`
          : problem
            ? `${problem} (fontego admin settings), or FONTEGO_SMTP_FROM`
            : "no SMTP: invitations and resets wait in fontego admin mail outbox for an admin to pass on. Set it in the admin settings, or with FONTEGO_SMTP_HOST",
      });
      ctx.db.close();
    } catch (e) {
      checks.push({ check: "data folder", ok: false, detail: (e as Error).message });
    }
    checks.push({ check: "listen", ok: true, detail: `${config.host}:${config.port} (public URL ${config.publicUrl})` });
    out({ ok: checks.every((c) => c.ok), checks }, checks.map((c) => `${c.ok ? "ok  " : "FAIL"} ${c.check}: ${c.detail}`).join("\n"));
    if (!checks.every((c) => c.ok)) process.exit(1);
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
    const email = sub ?? fail("init EMAIL");
    if (ctx.users.count() > 0) fail("This server already has users. Invite people with `fontego admin users invite`, or get a link with `admin-link EMAIL`.");
    const user = ctx.users.create(email, str("name") ?? "", true);
    const { link, expiresAt } = ctx.accounts.manualLink(user.email);
    const t = flags.token === true ? ctx.tokens.create(user.id, "first admin token", "person") : null;
    return out(
      { user: { id: user.id, email: user.email, isAdmin: true }, setupLink: link, expiresAt, ...(t ? { token: t.token } : {}) },
      [
        `Admin ${user.email} created. Open this link to choose your password (it works once, until ${expiresAt.slice(0, 16).replace("T", " ")} UTC):`,
        `  ${link}`,
        ...(t ? ["", "Token for the CLI (shown once, store it now):", `  ${t.token}`, "", `On your machine: fontego login ${config.publicUrl} --token <token>`] : []),
      ].join("\n"),
    );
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
    if (ctx.workspaces.get(slug)) fail(`workspace ${slug} already exists`);
    await ctx.repos.create(slug);
    const row = ctx.workspaces.create(slug, { name: str("name"), description: str("description"), category: str("category") });
    const owner = str("owner");
    if (owner) {
      const u = ctx.users.byEmail(owner) ?? fail(`no user ${owner}`);
      ctx.workspaces.setMember(row.id, u.id, "admin");
    }
    return out({ slug: row.slug, name: row.name, category: row.category }, `Workspace ${row.slug} created.`);
  }
  if (cmd === "workspace" && sub === "list") {
    const rows = ctx.workspaces.listAll();
    return out(rows, rows.map((w) => `${w.slug}${w.category ? `  [${w.category}]` : ""}  ${w.name}${w.archived ? "  (archived)" : ""}`).join("\n") || "(no workspaces)");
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

main().catch((e) => fail((e as Error).message));
