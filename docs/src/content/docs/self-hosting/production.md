---
title: Production
description: HTTPS, mail, backups and fontego-server doctor, before other people use your Fontego.
---

Before other people use your Fontego, run:

```sh
fontego-server doctor
```

It checks, one by one, and says what to do about each: git, the data folder (and that nobody else can enter it), the
database, the server admin, every workspace's repository, that the public URL answers as this server, its HTTPS certificate, that
the SMTP server connects and accepts the sign-in, and how old the last backup is. `--mail-to EMAIL` also sends a test
message. It exits with 1 when something fails, and with `--strict`, also when something needs attention.

## HTTPS

The server speaks plain HTTP and is meant to sit behind a proxy with HTTPS: Caddy, nginx, a Cloudflare Tunnel or your
load balancer. Then:

- set `FONTEGO_PUBLIC_URL` to its `https://` address;
- keep the server's own port on `127.0.0.1` (`FONTEGO_BIND` in Docker), so everything goes through the proxy;
- set `FONTEGO_CLIENT_IP_HEADER` to the header where the proxy puts the caller's address (`cf-connecting-ip` behind
  Cloudflare, `x-real-ip` for nginx). Without it, every caller has the proxy's address and they all share its limits.
  Set it only if all traffic comes through the proxy, or a caller could choose their own address.

For claude.ai and Claude Desktop to connect ([Connected apps](/guides/connected-apps/)), the public URL must be on the
internet, over HTTPS on port 443: they call from Anthropic's cloud, never from people's computers.

## Mail

Fontego sends mail for invitations and new passwords. Set the SMTP settings (`FONTEGO_SMTP_HOST`, `_PORT`, `_USER`,
`_PASSWORD_FILE`, `_FROM`, or from the admin settings; a password in the config goes only with a host and a port in
the config, [Configuration](/self-hosting/configuration/)), then check it:

```sh
fontego admin mail test you@example.org
```

Without SMTP nothing breaks: messages wait in `fontego admin mail outbox`, with their links, for a server admin to
pass on.

## Backups

Backups are yours to run: copy the data folder (in Docker, the `/data` volume), which holds the database (`gate.db`:
people, roles, workspaces and the logs) and every workspace's files and history (`repos/`). The server can keep
running. Copy the database first, with SQLite's own backup so the copy is whole, and the repositories after it:

```sh
sqlite3 /data/gate.db ".backup '/backups/today/gate.db'"
cp -a /data/repos /backups/today/repos
touch /var/lib/fontego-backup/last-success
```

Have your backup job touch a file when it succeeds and point `FONTEGO_BACKUP_STAMP` at it; `doctor` then
warns when the last backup is older than `maxAgeHours` in `[backups]` (36 by default).

### Restore

Put `gate.db` and `repos/` back in an empty data folder (mode 700, owned by the server's user) and start the server:
people, their tokens, roles and every workspace's history are as they were at the backup. `fontego-server doctor`
then checks that every workspace has its repository.

### Upgrades

A new version brings the database up to date when it starts. An older version won't run on a database a newer one
has upgraded: it stops and says so, without touching it. To go back to an older version, restore the backup taken
before the upgrade. In Docker, a new version is a `docker compose pull` away:
[Versions and updates](/self-hosting/install/#versions-and-updates).

## Facing the internet

What the server already does, so you don't have to:

- **Sign-ins can't exhaust the machine.** Password checks wait in a queue, two at a time; beyond that the server
  answers 503.
- **Limits per caller.** Failed sign-ins count per address and per email, and anonymous calls have a budget per
  address (then 429). An IPv6 caller counts as its /64.
- **Answers that never run in a browser.** API answers carry `nosniff` and a sandboxing Content Security Policy, so a
  file's content is never run as a page; the web app has its own strict policy. A form on another site can't post to
  the API.
- **Not indexed.** Every page says `noindex`, and `/robots.txt` disallows everything.
- **Git imports through the API reach only the public internet**, so nobody can make the server fetch from your
  private network. `[import] privateNetworks` allows it.
- **An app's description is read only from the public internet** (when someone is shown its connection page): https,
  public addresses only, no redirects, 5 KB at most.

Accounts are only ever created by an admin; there is no sign-up page.
