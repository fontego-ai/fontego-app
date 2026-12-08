---
title: Install
description: Run fontego-server from its image or from source, and set up the first admin and workspace without questions.
---

Fontego is one server with its data in one folder: every workspace (a Git repository each) and an SQLite database with
the accounts and the logs. It needs git 2.38 or newer, which the container already has.

To install it from the app store of a self-hosting platform (Unraid, Umbrel, TrueNAS, Portainer…) or with Render's
Deploy button, see [One-click installs](/self-hosting/one-click/).

## In Docker

The server's image is `ghcr.io/fontego-ai/fontego-server` (the same image is `fontego/fontego-server` on Docker Hub),
for linux/amd64 and linux/arm64. Every release has a `compose.yaml` that runs it. Put it in a folder of its own:

```sh
mkdir fontego-server && cd fontego-server
curl -fsSLO https://github.com/fontego-ai/fontego-app/releases/latest/download/compose.yaml
echo "FONTEGO_INIT_ADMIN=you@example.org" > .env
docker compose up -d --wait
docker compose logs server
```

With `FONTEGO_INIT_ADMIN`, the server makes that address its admin as it starts, and its log shows a link to choose
the password, for an hour ([The first run](#the-first-run)): no terminal inside the container is needed. Without it,
the server starts empty, and `fontego-server init` sets it up.

`compose.yaml` runs the container locked down: it writes only to its data volume and to `/tmp`, holds no Linux
capabilities, can't gain privileges, and has a ceiling of memory, CPU and processes, so whatever happens inside stays
inside. Never mount the Docker socket into it.

These variables, in the environment or in a `.env` file next to `compose.yaml`, change how it runs:

| Variable | Default | |
|---|---|---|
| `FONTEGO_VERSION` | `0.3` | The image's version: a minor line, whose latest fix `docker compose pull` brings, or one exact version, such as `0.3.0` (below) |
| `FONTEGO_BIND` | `127.0.0.1:8740` | Where the port is published on the machine. Keep it on `127.0.0.1` and put a proxy with HTTPS in front |
| `FONTEGO_PUBLIC_URL` | `http://localhost:8740` | The address people and their CLIs use, the one their browser opens; it goes in every link the server sends. Only the scheme, the host and maybe the port (`https://fontego.example.org`): Fontego is served at the root of its address, so the server doesn't start with a path, a query or a fragment |
| `FONTEGO_PORT` | `8740` | The port inside the container. You don't need to change it: the machine's port is `FONTEGO_BIND`'s |
| `FONTEGO_INIT_ADMIN` | none | The server admin's email, for [the first run](#the-first-run) as it starts |
| `FONTEGO_INIT_WORKSPACE`, `FONTEGO_INIT_WORKSPACE_TEMPLATE` | none | A first workspace (its id) and the template it starts from, such as `demo`. The other [first-run variables](#as-it-starts-without-a-terminal) go in its `environment` section |
| `FONTEGO_MEMORY` | `1g` | Memory limit; raise it for big workspaces |
| `FONTEGO_CPUS` | `1.0` | CPU limit |
| `COMPOSE_PROJECT_NAME` | the folder's name | Which install this is, below |

Mail, a config file and backups go in its `environment` section; `compose.yaml` has each one commented.

### Versions and updates

Each release's `compose.yaml` takes the latest image of its minor line, `0.3` for every 0.3.x, so fixes come with:

```sh
docker compose pull && docker compose up -d --wait
```

To stay on one version, write it in the `.env`: `FONTEGO_VERSION=0.3.0`. To move to a new minor line, download that
release's `compose.yaml` over yours (your `.env` stays), or set `FONTEGO_VERSION` to it. What each version brings is in
the [releases](https://github.com/fontego-ai/fontego-app/releases).

Back up before changing versions ([Backups](/self-hosting/backups/)): a newer server may move the database forward,
and an older one won't open it after that. It stops before writing anything and says so; going back is
`fontego-server restore DIR --database` with the older version.

### Two on one machine

Each install is a Compose project named after the folder of its `compose.yaml` (`fontego-server` above), with its
own container and data volume. Every `docker compose` command run in that folder goes to that install, and
`docker compose ls -a` lists the projects on the machine with the folder of each.

A second install on a machine that already runs one needs its own name and its own port, in the `.env` next to its
`compose.yaml`:

```sh
COMPOSE_PROJECT_NAME=fontego-staging
FONTEGO_BIND=127.0.0.1:8741
FONTEGO_PUBLIC_URL=http://127.0.0.1:8741
```

Two folders with the same name and no `COMPOSE_PROJECT_NAME` are the same project: the second `docker compose up`
would replace the first one's container with its own (Compose says `Recreate`), and its `down -v` would delete the
first one's data. Check `docker compose ls -a` before the first `up` on a machine that isn't new.

### Before it has a domain

On a remote machine, keep the port on `127.0.0.1` and reach it through an SSH tunnel, with the same port on both ends,
so the address is the same for the server and for your browser:

```sh
# On the server, in the .env next to compose.yaml
FONTEGO_BIND=127.0.0.1:8740
FONTEGO_PUBLIC_URL=http://127.0.0.1:8740

# On your computer, while you try it
ssh -N -L 8740:127.0.0.1:8740 you@your-server
```

Then `http://127.0.0.1:8740` is that server, in your browser and for `fontego login`. `FONTEGO_PUBLIC_URL` must be the
address your browser uses, because it goes in the links `init` prints and the invitations send, and in the CLI's
sign-in. When the server has a domain, set it to its `https://` address ([Production](/self-hosting/production/)).

## From source

To work on the server, or to run a commit that isn't released, clone the two repositories side by side:
`fontego-app`, the server, and `fontego-cli`, which holds `@fontego/core`, the contract the server shares with every
client.

```sh
git clone https://github.com/fontego-ai/fontego-app.git
git clone https://github.com/fontego-ai/fontego-cli.git
```

Use the `main` of both, or, for a release `vX.Y.Z` of `fontego-app`, the `fontego-cli` commit its `fontego-cli.ref`
names: the one that release was tested and its image built with. Between releases that file still names the last
release's pair, not `main`'s.

In Docker, `compose.build.yaml` builds the image from the checkout instead of pulling it, and names it after the
Compose project, so a second install's build never replaces the first one's:

```sh
cd fontego-app
docker compose -f compose.yaml -f compose.build.yaml up -d --build --wait
```

With [Bun](https://bun.sh) 1.3.14 or newer and git 2.38 or newer, without Docker:

```sh
(cd fontego-cli && bun install)
cd fontego-app && bun install
FONTEGO_DATA_DIR=/var/lib/fontego bun server/src/main.ts serve
```

The data folder is created with mode 0700: only the server's user may enter it. One that is already there and the
server's own, but open to others (as an app platform often mounts it), is closed to 0700 when the server starts, and
its log says so. One the server's user can't write stops it, saying whose it is and what to do.

## The first run

A new server needs its admin, and maybe a first workspace. It sets them up without asking anything, so a script, an
agent, or a platform that installs apps in one click can install Fontego from start to finish:

- **The server admin:** an email, with a link to choose a password.
- **The visible name** of the web app. An admin can change it later.
- **The first workspace**, with the admin as its admin. It starts empty, or filled from a template, a folder or `.zip`
  on the server's machine, or a Git repository.
- **A token** for scripts and CI, only from `fontego-server init --token`.

Two ways do it, the same way: the server itself as it starts, from variables, with no terminal; or
`fontego-server init` in a terminal. Until someone has chosen a password, the web app's sign-in page says the server
waits for its first admin, and where the link is.

### As it starts, without a terminal

Name the admin, and maybe a first workspace, in the server's environment (in Docker, the `.env` next to
`compose.yaml`), then start it:

```sh
FONTEGO_INIT_ADMIN=you@example.org
FONTEGO_INIT_WORKSPACE=notes
FONTEGO_INIT_WORKSPACE_TEMPLATE=demo
```

The link to choose the password is in the server's log: `docker compose logs server`, or the log your platform shows.
With mail set up, it goes to the admin's address too. How it behaves:

- **Only while the server waits for that admin,** that is, while nobody has chosen a password yet and it has no
  account, or only that admin's. Each start then does the whole first run: what is already there stays, and what
  failed before is tried again.
- **Each of those starts prints a new link,** which works once, for an hour, and the link before stops working. A log
  is kept longer, and read by more people, than a terminal. To get a new one, start the server again
  (`docker compose restart server`): the last link in the log is the one that works.
- **Once the password is chosen, it does nothing more:** no link, and a workspace deleted later doesn't come back. The
  variable can stay or go; `fontego-server doctor` says it is done.
- **It never makes a token,** which would be printed in the log: make one in the web app (Your account) or with
  `fontego account tokens create`.
- **A server in use, or set up with another admin,** isn't touched, not even for an admin invited there who hasn't
  accepted yet: the log and `doctor` say so, and what to do instead.
- **A first run that can't be done** (a template that isn't there, a Git repository out of reach) stops the server,
  with the reason in its log, as a wrong setting does. Once it is fixed, the next start does it.

Every key of `[init]` in the config file but the token has a variable, which wins over the key:

| Variable | `[init]` key | `init` option |
|---|---|---|
| `FONTEGO_INIT_ADMIN` | `admin` | `EMAIL` |
| `FONTEGO_INIT_ADMIN_NAME` | `adminName` | `--admin-name` |
| `FONTEGO_INIT_DISPLAY_NAME` | `displayName` | `--display-name` |
| `FONTEGO_INIT_WORKSPACE` | `slug` in `[init.workspace]` | `--workspace` |
| `FONTEGO_INIT_WORKSPACE_NAME` | `name` | `--workspace-name` |
| `FONTEGO_INIT_WORKSPACE_DESCRIPTION` | `description` | `--workspace-description` |
| `FONTEGO_INIT_WORKSPACE_CATEGORY` | `category` | `--workspace-category` |
| `FONTEGO_INIT_WORKSPACE_ICON` | `icon` | `--workspace-icon` |
| `FONTEGO_INIT_WORKSPACE_TAGS` | `tags` (split by commas) | `--workspace-tags` |
| `FONTEGO_INIT_WORKSPACE_TEMPLATE` | `template` | `--template` |
| `FONTEGO_INIT_WORKSPACE_FROM` | `from` | `--from` |
| `FONTEGO_INIT_WORKSPACE_GIT` | `git` | `--git` |
| `FONTEGO_INIT_WORKSPACE_BRANCH` | `branch` | `--branch` |
| `FONTEGO_INIT_WORKSPACE_HISTORY` | `history` (`true` or `false`) | `--no-history` |

An empty variable counts as unset, so `compose.yaml` passes each one through as it is.

### With `fontego-server init`

```sh
fontego-server init you@example.org --display-name "Our team" --workspace notes --template demo --token
```

- **The server admin:** the email given, with a link to choose a password, which `init` prints (it works for a day),
  and mails when the server has mail.
- **A token** for scripts and CI, with `--token`, printed once: every workspace of the admin, reading and writing, for
  90 days. It can't administer anything: to do that from a terminal, sign in with `fontego login`, which works on a
  server too (it shows a code to type in your browser).
- **The visible name** of the web app, with `--display-name`.
- **The first workspace**, with `--workspace SLUG`. It starts empty, or filled from:
  - `--template NAME`: a template. `fontego-server templates` lists them; the server ships the ones in `examples/`,
    and the config's `templatesDir` adds your own, one folder each.
  - `--from PATH`: a folder or a `.zip` on the server's machine. In Docker, mount it first (the `/import` volume in
    `compose.yaml`).
  - `--git URL|PATH`: a Git repository, with its history; `--branch` picks the branch and `--no-history` takes only
    its last version.

  `--workspace-name`, `--workspace-description`, `--workspace-category`, `--workspace-icon` and `--workspace-tags`
  describe it; the icon and the tags, left out, are the template's ([Templates](/admin/templates/)).

Each option has its key in the `[init]` table of the config file, and its variable above, so one file (or the variables
alone) can describe a whole install; options on the command line win. Running `init` again changes nothing that is
already there, with one exception: while the admin has no password, it prints a new link to choose one, and the link
printed before stops working (`init` says so).

Every file brought in goes through the checks of any write (secrets, size, rejected paths) and the ignore rules the
source carries (its `.fontegoignore` files). What is left out is listed. A failed import leaves no workspace behind.
If `init` is stopped while it fills the workspace (Ctrl+C, the machine going down), run it again: the workspace is
made afresh.

In Docker, run it inside the container:

```sh
docker compose exec server fontego-server init you@example.org --workspace notes --template demo --token
docker compose exec server fontego-server doctor
```

In a container, `127.0.0.1` is the container itself, so `doctor` can't open a public URL on the machine's own address:
it checks that the server answers inside and that the public URL's port is the one `FONTEGO_BIND` publishes, and says
which to change when they don't agree.

## Then

- Choose your password at the link the server's log or `init` printed, then sign in with the CLI too:
  `fontego login <public URL>`.
- Invite people: [People and accounts](/admin/people/).
- Before others use it: [Production](/self-hosting/production/).

Every command of `fontego-server` is in the [server reference](/reference/server/).
