// `fontego-server doctor`: what works and what production still needs, each with what to do about it. A check
// fails when something is broken (git missing, a folder others can read, a public URL nothing answers at, a bad
// certificate, mail that can't go out, backups that stopped), and needs attention when the server works but isn't
// ready for other people yet (plain HTTP, no SMTP, no backups declared).
//
// Backups are the deployment's to schedule: `fontego-server backup DIR --stamp` makes one and touches a file when it
// succeeds ([backups] stamp in the config), and doctor only checks how old that file is.

import { accessSync, constants, existsSync, statfsSync, statSync } from "node:fs";
import { connect, type PeerCertificate } from "node:tls";
import { join } from "node:path";
import { betaTurnOn, formatBytes } from "@fontego/core";
import { VERSION, type Config } from "../config.ts";
import { SCHEMA_VERSION, schemaVersion } from "../db/database.ts";
import { ApiError } from "../errors.ts";
import { readExtensions } from "../extensions/extensions.ts";
import { betaOn } from "../beta.ts";
import { git } from "../git.ts";
import { testMail } from "../mail/messages.ts";
import { smtpTransport, type TransportFactory } from "../mail/transport.ts";
import { buildContext } from "../server.ts";
import { packRoom } from "../storage/git-disk.ts";
import { packNeeded } from "../storage/upkeep.ts";
import { firstRunWould, planFromConfig } from "./init.ts";
import { readTemplates, TEMPLATE_MANIFEST } from "../workspaces/templates.ts";

export type CheckStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  check: string;
  status: CheckStatus;
  /** status is "ok": kept for scripts written for the first doctor */
  ok: boolean;
  detail: string;
  /** What to do about it */
  hint?: string;
}

export interface DoctorReport {
  version: string;
  /** Nothing failed: the server works */
  ok: boolean;
  /** Nothing failed and nothing needs attention: ready for other people */
  ready: boolean;
  checks: DoctorCheck[];
}

const GIB = 1024 ** 3;
/** Backing up, scheduling it, taking it off the machine and restoring, step by step */
const BACKUPS_GUIDE = "https://docs.fontego.ai/self-hosting/backups/";

function freeBytesOf(dir: string): number | null {
  try {
    const fs = statfsSync(dir);
    return fs.bavail * fs.bsize;
  } catch {
    return null;
  }
}

function isLocalHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h) || h === "0.0.0.0";
}

/** The same interface, as far as reaching a published port goes: every interface reaches the loopback too. */
function sameInterface(published: string, host: string): boolean {
  const p = published.replace(/^\[|\]$/g, "").toLowerCase();
  if (p === "" || p === "0.0.0.0" || p === "::") return true;
  return isLocalHost(p) && isLocalHost(host) ? true : p === host.replace(/^\[|\]$/g, "").toLowerCase();
}

const urlPort = (u: URL) => Number(u.port || (u.protocol === "https:" ? 443 : 80));

/**
 * Where Docker publishes the server's port on its machine, as compose.yaml passes it (FONTEGO_BIND: "127.0.0.1:8740",
 * "8740", "[::1]:8740"). Null when it isn't known or doesn't read as an address.
 */
export function publishedAt(raw: string | null): { raw: string; host: string; port: number } | null {
  const m = raw ? /^(?:(\[[^\]]*\]|[^:]*):)?(\d{1,5})$/.exec(raw.trim()) : null;
  const port = m ? Number(m[2]) : 0;
  return m && port > 0 && port <= 65535 ? { raw: raw!.trim(), host: m[1] ?? "", port } : null;
}

/** Whether doctor runs in a container: compose.yaml says where it publishes the port, or Docker or Podman left their mark. */
function inContainer(config: Config): boolean {
  return config.published !== null || existsSync("/.dockerenv") || existsSync("/run/.containerenv");
}

/** The server as seen from its own machine: where it listens, through the loopback when it listens on every interface. */
function ownUrl(config: Config): string {
  const h = config.host.replace(/^\[|\]$/g, "");
  const host = h === "0.0.0.0" || h === "" ? "127.0.0.1" : h === "::" ? "[::1]" : h.includes(":") ? `[${h}]` : h;
  return `http://${host}:${config.port}`;
}

type Health = { kind: "same" } | { kind: "other"; name: string; version: string } | { kind: "status"; status: number } | { kind: "none"; cause: string };

/** Who answers Fontego's health check at an address: this server, another one, something else, or nothing. */
async function health(base: string | URL, name: string): Promise<Health> {
  try {
    const res = await fetch(new URL("/v1/health", base), { signal: AbortSignal.timeout(8000), redirect: "manual" });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; version?: string; name?: string } | null;
    if (!res.ok || !body?.ok) return { kind: "status", status: res.status };
    return body.version === VERSION && body.name === name ? { kind: "same" } : { kind: "other", name: body.name ?? "?", version: body.version ?? "" };
  } catch (e) {
    return { kind: "none", cause: (e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code ?? (e as Error).message };
  }
}

const whatAnswers = (h: Health) => (h.kind === "none" ? h.cause : h.kind === "status" ? `it answers ${h.status}` : h.kind === "other" ? `another server answers, ${h.name} ${h.version}` : "it answers");

/** The certificate a server shows, and whether this machine trusts it. */
function peerCertificate(host: string, port: number): Promise<{ authorized: boolean; error?: string; cert: PeerCertificate }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, servername: host, rejectUnauthorized: false, timeout: 8000 }, () => {
      const cert = socket.getPeerCertificate();
      resolve({ authorized: socket.authorized, error: socket.authorizationError ? String(socket.authorizationError) : undefined, cert });
      socket.end();
    });
    socket.on("timeout", () => {
      socket.destroy();
      reject(new Error("no answer in 8 s"));
    });
    socket.on("error", reject);
  });
}

const days = (ms: number) => Math.floor(ms / 86_400_000);

export async function runDoctor(
  config: Config,
  /** `container`: whether it runs in one, when the test says (else it looks: FONTEGO_BIND, /.dockerenv, /run/.containerenv) */
  opts: { mailTo?: string; transport?: TransportFactory; container?: boolean } = {},
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (check: string, status: CheckStatus, detail: string, hint?: string) => checks.push({ check, status, ok: status === "ok", detail, ...(hint ? { hint } : {}) });

  // git
  try {
    const v = new TextDecoder().decode((await git(["--version"])).stdout).trim();
    const [, major = "0", minor = "0"] = /(\d+)\.(\d+)/.exec(v) ?? [];
    const ok = Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 38);
    add("git", ok ? "ok" : "fail", ok ? v : `${v} (needs 2.38 or newer)`, ok ? undefined : "Install a newer git.");
  } catch {
    add("git", "fail", "git is not installed or not in PATH", "Install git 2.38 or newer.");
  }

  let ctx;
  try {
    ctx = buildContext(config);
  } catch (e) {
    // A database a newer version upgraded: this one won't run on it.
    if (e instanceof ApiError && e.code === "schema_too_new") add("database", "fail", e.message, e.hint);
    else add("data folder", "fail", `${config.dataDir}: ${(e as Error).message}`, "The server's user must be able to create and write that folder.");
    return finish(checks);
  }

  try {
    // The data folder: the server's own, closed to everyone else, writable, with room.
    const dir = config.dataDir;
    const st = statSync(dir);
    const uid = process.getuid?.();
    const problems: string[] = [];
    let status: CheckStatus = "ok";
    if (st.mode & 0o007) (problems.push(`other users can ${st.mode & 0o004 ? "read" : "enter"} it (mode ${(st.mode & 0o777).toString(8)})`), (status = "fail"));
    else if (st.mode & 0o070) (problems.push(`its group can enter it (mode ${(st.mode & 0o777).toString(8)})`), (status = "warn"));
    const db = join(dir, "gate.db");
    if (existsSync(db) && statSync(db).mode & 0o077) (problems.push("gate.db can be read by others"), (status = "fail"));
    if (uid !== undefined && st.uid !== uid) {
      problems.push(`it belongs to user ${st.uid}, and the server runs as ${uid}`);
      if (status === "ok") status = "warn";
    }
    try {
      accessSync(dir, constants.W_OK);
    } catch {
      problems.push("the server can't write in it");
      status = "fail";
    }
    let room = "";
    try {
      const fs = statfsSync(dir);
      const free = fs.bavail * fs.bsize;
      room = `, ${(free / GIB).toFixed(1)} GiB free`;
      if (free < GIB) {
        problems.push(`only ${(free / GIB).toFixed(2)} GiB free`);
        if (status === "ok") status = "warn";
      }
    } catch {}
    add(
      "data folder",
      status,
      problems.length ? `${dir}: ${problems.join("; ")}` : `${dir}, only the server's user can enter it${room}`,
      status === "ok" ? undefined : `chmod 700 ${dir}, and run the server as the user that owns it. Every workspace and the database are in there.`,
    );

    add("database", "ok", `gate.db at schema version ${schemaVersion(ctx.db)} of ${SCHEMA_VERSION}`);

    // The admin, and the first run the config asks the server to do when it starts (FONTEGO_INIT_ADMIN)
    const admins = ctx.users.list().filter((u) => u.is_admin && !u.disabled);
    let named: string | null = null;
    try {
      named = planFromConfig(config.init).admin?.trim() || null;
    } catch (e) {
      add("first run", "fail", (e as Error).message, "Fix [init] in the config file: the server stops at start while it is wrong.");
    }
    // Whether starting the server again does the first run (and prints a new link)
    const startDoesIt = !!named && firstRunWould(ctx.users, named) === "run";
    const restart = inContainer(config) ? "restart the container (docker compose restart server)" : "start the server again";
    if (!admins.length) {
      add(
        "admin",
        "fail",
        "no server admin yet",
        startDoesIt
          ? `The server makes ${named} its admin when it starts (FONTEGO_INIT_ADMIN): ${restart}, and see what it says in its log.`
          : "Name one: set FONTEGO_INIT_ADMIN=EMAIL and start the server again, or run fontego-server init EMAIL.",
      );
    } else if (!admins.some((a) => ctx!.users.byEmail(a.email)?.password_hash)) {
      const waiting = startDoesIt ? named : null;
      add(
        "admin",
        "warn",
        `${admins.map((a) => a.email).join(", ")}: no password set yet`,
        waiting
          ? `Open the link the server printed in its log when it started (${inContainer(config) ? "docker compose logs server, or the platform's log" : "journalctl, when it runs under systemd"}), which also went by mail if it has mail. It works for an hour: for a new one, ${restart}, or fontego-server admin-link ${waiting}.`
          : `Open the link init printed, or get a new one: fontego-server admin-link ${admins[0]!.email}`,
      );
    } else add("admin", "ok", `${admins.length} server admin(s), ${ctx.users.count()} account(s)`);
    if (named) {
      // What the first run at start would do, without doing it
      const would = firstRunWould(ctx.users, named);
      if (would !== "run" && would.status === "done") {
        add("first run", "ok", `done: ${named} chose a password, so the first run has nothing more to do: FONTEGO_INIT_ADMIN, or admin in [init], can go`);
      } else if (would !== "run" && would.status === "skipped") {
        add("first run", "warn", `FONTEGO_INIT_ADMIN (or admin in [init]) names ${named}, but the server does nothing with it: ${would.reason}`, would.hint);
      }
    }

    // Storage: every workspace has its repository.
    const missing: string[] = [];
    for (const w of ctx.workspaces.listAll()) if (!(await ctx.repos.exists(w.slug))) missing.push(w.slug);
    const count = ctx.workspaces.listAll().length;
    add(
      "storage",
      missing.length ? "fail" : "ok",
      missing.length ? `${ctx.repos.kind}: no repository for ${missing.join(", ")}` : `${ctx.repos.kind}, ${count} workspace(s)`,
      missing.length ? "Restore those repositories from a backup, or delete the workspaces." : undefined,
    );
    // Repositories: what they take, and whether each one is packed as the server keeps them (storage/upkeep.ts)
    let total = 0;
    let looseObjects = 0;
    let counted = 0;
    const unpacked: string[] = [];
    let noRoom = false;
    const diskFree = freeBytesOf(dir);
    for (const w of ctx.workspaces.listAll()) {
      const s = await ctx.repos.objects(w.slug);
      if (!s) continue;
      counted++;
      total += s.loose.bytes + s.packed.bytes;
      looseObjects += s.loose.objects;
      const needs = packNeeded(s, "auto");
      const said: string[] = [];
      if (s.leftovers) said.push(`a pack cut short left ${s.leftovers} copy(ies) of a pack, counted twice`);
      else if (needs === "full") said.push(`${s.packed.packs} packs`);
      if (needs === "loose") said.push(`${s.loose.objects} loose objects (${formatBytes(s.loose.bytes)})`);
      if (needs && diskFree !== null && diskFree < packRoom(s, needs)) {
        said.push(`no room to pack it: it needs ${formatBytes(packRoom(s, needs))} free`);
        noRoom = true;
      }
      if (said.length) unpacked.push(`${w.slug}: ${said.join(", ")}`);
    }
    add(
      "repositories",
      unpacked.length ? "warn" : "ok",
      unpacked.length
        ? `waiting to be packed: ${unpacked.join("; ")}`
        : `${counted} repositor${counted === 1 ? "y" : "ies"}, ${formatBytes(total)} on disk, packed (${looseObjects} loose object(s) from recent writes)`,
      unpacked.length
        ? noRoom
          ? `Free some room on the disk (${diskFree === null ? "?" : formatBytes(diskFree)} free): a pack writes its new packs before the old copies go. Then fontego-server repack.`
          : "The server packs a repository a few minutes after it is written to, and every one a minute after it starts. To do it now: fontego-server repack, or fontego admin storage repack."
        : undefined,
    );

    // Creations that didn't finish: nobody sees them, and their id stays taken until they are redone or deleted.
    const unfinished = ctx.workspaces.unfinished();
    const interrupted = unfinished.filter((w) => !w.running);
    if (unfinished.length) {
      add(
        "workspace creation",
        interrupted.length ? "warn" : "ok",
        unfinished.map((w) => `${w.slug} ${w.running ? "is being created" : "was interrupted"} (started ${w.created_at.slice(0, 16).replace("T", " ")} UTC)`).join("; "),
        interrupted.length
          ? `Create it again to start it afresh, or delete what it left: fontego admin workspaces delete ${interrupted[0]!.slug} --confirm ${interrupted[0]!.slug}`
          : undefined,
      );
    }

    // Templates: their folders read, and each one's manifest too, or nothing can be made from it.
    const { templates, unreadable } = readTemplates(config);
    const broken = templates.filter((t) => t.problem);
    const templateProblems = [...unreadable.map((u) => `can't read ${u}`), ...broken.map((t) => `${t.name} (${t.from}): ${t.problem}`)];
    add(
      "templates",
      templateProblems.length ? "warn" : "ok",
      templateProblems.length ? templateProblems.join("; ") : `${templates.length} template(s)${templates.length ? `: ${templates.map((t) => t.name).join(", ")}` : ""}`,
      templateProblems.length
        ? [
            unreadable.length ? "Let the server's user read templatesDir." : "",
            broken.length ? `Fix each template's ${TEMPLATE_MANIFEST} (icon, tags and [folders]); until then no workspace can start from it.` : "",
          ]
            .filter(Boolean)
            .join(" ")
        : undefined,
    );

    // Extensions, when the config names their folder: each one's manifest read, or its views aren't offered.
    if (config.extensionsDir) {
      const { extensions, unreadable } = readExtensions(config);
      const wrong = extensions.filter((e) => e.problem);
      const problems = [...(unreadable ? [`can't read ${unreadable}`] : []), ...wrong.map((e) => `${e.id}: ${e.problem}`)];
      const missing = !unreadable && !existsSync(config.extensionsDir);
      // They are in beta: installed but off, the web app offers none of them
      const off = betaOn(ctx, "extensions") ? "" : ` (off: extensions are in beta; ${betaTurnOn("extensions")})`;
      add(
        "extensions",
        problems.length || missing ? "warn" : "ok",
        missing
          ? `${config.extensionsDir} doesn't exist`
          : problems.length
            ? problems.join("; ")
            : `${extensions.length} extension(s)${extensions.length ? `: ${extensions.map((e) => `${e.id} ${e.version}`).join(", ")}` : ""}${off}`,
        missing
          ? "Create the folder, or take extensionsDir out of the config."
          : problems.length
            ? [
                unreadable ? "Let the server's user read extensionsDir." : "",
                wrong.length ? "Fix each extension's fontego-extension.json; until then its views aren't offered." : "",
              ]
                .filter(Boolean)
                .join(" ")
            : undefined,
      );
    }

    // The public URL: something answers there, and it is this server.
    const url = new URL(config.publicUrl);
    const local = isLocalHost(url.hostname);
    const name = ctx.settings.displayName();
    const inside = opts.container ?? inContainer(config);
    const published = publishedAt(config.published);
    const where = local ? ", but only on this machine" : "";
    const localHint = "Set FONTEGO_PUBLIC_URL (or publicUrl) to the address people and their CLIs will use.";
    if (inside && local) {
      // In a container, 127.0.0.1 is the container itself, not the machine the public URL means: ask the server here,
      // and compare the public URL with where Docker publishes its port.
      const self = await health(ownUrl(config), name);
      const port = urlPort(url);
      if (self.kind !== "same") {
        add("public URL", "fail", `the server doesn't answer inside its container, on port ${config.port} (${whatAnswers(self)})`, "Is it running? docker compose ps and docker compose logs server say.");
      } else if (!published) {
        add(
          "public URL",
          "warn",
          `${config.publicUrl} is the machine's address, which can't be reached from inside this container; the server answers inside, on port ${config.port}`,
          `Check it from the machine: curl ${new URL("/v1/health", url)}. ${localHint}`,
        );
      } else if (published.port !== port || !sameInterface(published.host, url.hostname)) {
        add(
          "public URL",
          "fail",
          `${config.publicUrl} is ${url.hostname} port ${port} of the machine, but Docker publishes the server at ${published.raw} (FONTEGO_BIND)`,
          `Make them agree in the .env next to compose.yaml (FONTEGO_BIND=127.0.0.1:${port}, or FONTEGO_PUBLIC_URL=http://127.0.0.1:${published.port}), then docker compose up -d.`,
        );
      } else {
        add("public URL", "warn", `${config.publicUrl} is only on this machine: Docker publishes the server there (FONTEGO_BIND), and inside the container it answers on port ${config.port}`, localHint);
      }
    } else {
      const at = await health(url, name);
      if (at.kind === "same") add("public URL", local ? "warn" : "ok", `${config.publicUrl} answers${where}`, local ? localHint : undefined);
      else if (at.kind === "other") add("public URL", "warn", `${config.publicUrl} answers, but as another server (${at.name} ${at.version})`, "Check that the proxy sends that address to this server.");
      else if (at.kind === "status") add("public URL", "fail", `${config.publicUrl} answers ${at.status}, not Fontego's health check`, "Check the proxy: it must pass every path to the server.");
      else {
        // Nothing there: whether the server answers where it listens says if it is down or the address leads elsewhere.
        const running = (await health(ownUrl(config), name)).kind === "same";
        const listens = inside
          ? published
            ? `${published.raw} on the machine that runs Docker (FONTEGO_BIND)`
            : "the port Docker publishes on the machine that runs it (FONTEGO_BIND)"
          : ["0.0.0.0", "::", ""].includes(config.host)
            ? `port ${config.port} of this machine`
            : ownUrl(config);
        const detail = `nothing answers at ${config.publicUrl} (${at.cause})`;
        if (!running) add("public URL", "fail", `${detail}, nor the server itself on port ${config.port}`, inside ? "Is it running? docker compose ps and docker compose logs server say." : "Is the server running (fontego-server serve)?");
        else if (local) {
          add("public URL", "fail", `${detail}; the server answers at ${ownUrl(config)}`, `Set FONTEGO_PUBLIC_URL (or publicUrl) to ${ownUrl(config)}, or pass ${config.publicUrl} to it.`);
        } else add("public URL", "fail", `${detail}; the server itself answers`, `Do DNS and the proxy point that address at ${listens}?`);
      }
    }

    // HTTPS
    if (url.protocol === "https:") {
      try {
        const port = Number(url.port || 443);
        const { authorized, error, cert } = await peerCertificate(url.hostname, port);
        const left = cert.valid_to ? days(new Date(cert.valid_to).getTime() - Date.now()) : NaN;
        const issuer = (cert.issuer as { O?: string; CN?: string } | undefined)?.O ?? (cert.issuer as { CN?: string } | undefined)?.CN ?? "?";
        if (!authorized) add("HTTPS", "fail", `the certificate of ${url.hostname} isn't valid: ${error}`, "Use a certificate a browser trusts (Let's Encrypt through your proxy, or Cloudflare).");
        else if (left < 14) add("HTTPS", "warn", `the certificate ends in ${left} day(s) (${cert.valid_to})`, "Check that it renews on its own.");
        else add("HTTPS", "ok", `valid certificate for ${url.hostname}, from ${issuer}, ${left} days left`);
      } catch (e) {
        add("HTTPS", "fail", `couldn't open HTTPS to ${url.host}: ${(e as Error).message}`, "Check the proxy and the firewall.");
      }
    } else if (local) {
      add("HTTPS", "warn", "plain HTTP on this machine: fine to try it, not for other people", "Behind a domain, put a proxy with HTTPS in front and set the public URL to https://...");
    } else {
      add("HTTPS", "fail", `${config.publicUrl} is plain HTTP: passwords, links and tokens would travel in the clear`, "Put a proxy with HTTPS in front (Caddy, nginx with Let's Encrypt, a Cloudflare Tunnel) and set the public URL to https://...");
    }

    // Mail: it can go out (connects and signs in), and a real message when asked.
    const smtp = ctx.settings.mail.current();
    const problem = ctx.settings.mail.problem();
    const waiting = ctx.outbox.held(1000).length;
    const held = waiting ? `; ${waiting} message(s) wait in fontego admin mail outbox` : "";
    if (problem) {
      add(
        "mail",
        "fail",
        problem,
        problem.startsWith("the config sets the SMTP password")
          ? "Set them where the password is set, in the server's environment or config file, and restart it."
          : "Set it in the admin settings (fontego admin settings), or with FONTEGO_SMTP_FROM.",
      );
    }
    else if (!smtp) {
      add("mail", "warn", `no SMTP: invitations and new passwords wait for an admin to pass them on${held}`, "Set an SMTP service in the admin settings, or with FONTEGO_SMTP_HOST and the rest.");
    } else {
      const where = `SMTP ${smtp.host}:${smtp.port}${smtp.secure ? " (TLS)" : ""} as ${smtp.from}, from ${ctx.settings.mail.source()}`;
      const transport = (opts.transport ?? smtpTransport)(smtp);
      try {
        if (opts.mailTo) {
          await transport.send(testMail({ instance: ctx.settings.displayName(), to: opts.mailTo }));
          add("mail", "ok", `${where}; a test message went to ${opts.mailTo}${held}`);
        } else {
          await transport.verify?.();
          add("mail", "ok", `${where}; it connects and signs in${held}`, `To see a message arrive: fontego-server doctor --mail-to EMAIL`);
        }
      } catch (e) {
        add("mail", "fail", `${where}: ${(e as Error).message}`, "Check the host, port, TLS and the account in the SMTP settings.");
      } finally {
        transport.close();
      }
    }

    // Backups
    const b = config.backups;
    const job = inContainer(config)
      ? "docker compose exec -T server fontego-server backup /backups/$(date +%Y%m%d-%H%M%S) --stamp --keep 7"
      : "fontego-server backup /var/backups/fontego/$(date +%Y%m%d-%H%M%S) --stamp --keep 7";
    if (!b) {
      add(
        "backups",
        "warn",
        "none declared: Fontego doesn't back itself up",
        `Schedule a backup (cron or a systemd timer): ${job}, and declare the file --stamp touches, FONTEGO_BACKUP_STAMP=PATH (or stamp in [backups]), so this check knows it runs. Then take the backups off this machine: ${BACKUPS_GUIDE}`,
      );
    } else if (!existsSync(b.stamp)) {
      add("backups", "fail", `declared, but ${b.stamp} isn't there: no backup has finished yet`, `Run the backup once (${job}), and schedule it: ${BACKUPS_GUIDE}`);
    } else {
      const hours = (Date.now() - statSync(b.stamp).mtimeMs) / 3_600_000;
      const ago = hours < 48 ? `${hours.toFixed(1)} h ago` : `${days(hours * 3_600_000)} days ago`;
      if (hours > b.maxAgeHours) add("backups", "fail", `the last backup finished ${ago}, more than ${b.maxAgeHours} h`, `Check the backup job: it has stopped, or fails (run it by hand to see why: ${job}). ${BACKUPS_GUIDE}`);
      else add("backups", "ok", `the last backup finished ${ago}`);
    }

    add("listen", "ok", `${config.host}:${config.port} (public URL ${config.publicUrl}), storage ${ctx.repos.kind}, identity ${ctx.identity.kind}`);
  } finally {
    ctx.db.close();
  }
  return finish(checks);
}

function finish(checks: DoctorCheck[]): DoctorReport {
  const ok = checks.every((c) => c.status !== "fail");
  return { version: VERSION, ok, ready: ok && checks.every((c) => c.status === "ok"), checks };
}

export function doctorText(r: DoctorReport): string {
  const mark = { ok: "ok  ", warn: "WARN", fail: "FAIL" } as const;
  const lines = r.checks.map((c) => `${mark[c.status]} ${c.check}: ${c.detail}${c.hint && c.status !== "ok" ? `\n     ${c.hint}` : ""}`);
  const todo = r.checks.filter((c) => c.status !== "ok").length;
  lines.push("", r.ready ? "Ready for production." : r.ok ? `It works; ${todo} thing(s) to see to before production.` : "Something is broken: see FAIL above.");
  return lines.join("\n");
}
