# Changelog

What changes in each version of the server and the web app, newest first. Each version is a tag `vX.Y.Z`, a GitHub
release with its `compose.yaml`, and the image `ghcr.io/fontego-ai/fontego-server:X.Y.Z`. The `fontego` command has
its own changelog, in its [releases](https://github.com/fontego-ai/fontego-cli/releases).

## 0.4.0

Backups while the server runs, repositories that the server packs by itself, taking files out of a history, and
tokens and connected apps that see only the people of their workspaces. Works with `fontego` 0.4.0, and with older
ones for what they already did. The database moves to schema version 25, which a 0.3 server doesn't open: copy the
data folder with the server stopped before updating (from this version on, `fontego-server backup` makes a copy with
the server running). A minute after it starts, the server packs every repository that needs it, in the background;
`doctor` says if one waits for room on the disk.

### Removing files from a history

- **`fontego admin history remove WORKSPACE PATH...`** takes files or folders out of every commit of a workspace, for
  good: a secret, or what should never have gone in. It says first what it would take (files, versions, size, the
  commits that change; `--check` only that) and, at a terminal, asks for the workspace's id; `--yes` for scripts. In
  the web app, server admins have it in the workspace's Settings, with the same check and the id typed. Server admins
  only.
- **Nothing half done:** the server keeps a copy of the repository first, to undo it (7 days by default,
  `--keep-days`), and does nothing without room for it; the workspace takes no writes meanwhile (503
  `history_rewriting`, which sync and watch wait out), reads go on, and a server stopped half-way finishes it, or
  leaves it as it was, when it starts. The space is freed at once. A last commit says what was taken out.
- **Every old commit id still works:** history, files, activity, sync and links answer for the commits of before, and
  synced copies follow by themselves, keeping what they had of those paths on their disk, never sent again (the server
  refuses those contents at any path). A `history` live event when it starts and when it ends.
- **`fontego admin history removals`, `undo` and `drop-copy`:** what was taken out, each with its copy; the last one
  put back as it was, with what was written since on top; its copy dropped before its date.
- **The guide Removing files from a workspace's history.**

### Backups

- **`fontego-server backup DIR`** backs the server up while it runs, into a new folder: the database, each
  workspace's files and whole history as a Git bundle, and a manifest with each file's SHA-256, written last. A backup
  that stops half-way never looks whole. `--stamp` touches the file doctor checks (`FONTEGO_BACKUP_STAMP`), and
  `--keep N` keeps the newest N next to it. Configs and secrets never go in.
- **`fontego-server restore DIR`** checks the whole backup first (whole, a format and schema this version knows, every
  file as written), then restores it into an empty data folder. `--database` puts back only the database, to go back
  to the version before an upgrade, when no server has it open and every repository is as the backup has it; the one
  that was there is set aside.
- **`compose.yaml` mounts `/backups`,** a volume of its own or the folder `FONTEGO_BACKUPS` names, for
  `docker compose exec -T server fontego-server backup /backups/...`.
- **The guide Backups:** making them, scheduling them with cron or a systemd timer, taking them off the machine
  (restic or rclone, for example), restoring, going back after an upgrade and moving to another machine. doctor's
  backups check points to it.

### One-click installs

- **The guide One-click installs:** Fontego from the app stores of TrueNAS, Umbrel, Runtipi and Portainer, on its way
  to Unraid, CasaOS, Cosmos, Dokploy and Easypanel, and on Render. Each store's template was tried from an empty
  install to a synced workspace (Render's not yet on a paid instance). They live in `fontego-ai/app-stores`, which
  moves them to each release.
- **Deploy to Render,** from the button in the README and the guides: `render.yaml` runs the published image as one
  web service with its data on a disk (which needs a paid instance type), and asks only for the admin's email.
- **The public URL from the platform:** without `FONTEGO_PUBLIC_URL` (or `publicUrl`), the server takes the address
  Render gives the service (`RENDER_EXTERNAL_URL`), since a Blueprint can't name a service's own address.
- **A data folder an app platform mounts open** (Unraid's appdata is 777) is closed to the server's user (0700) when
  the server starts and owns it, and its log says so, so `doctor` no longer fails on it. One the server's user can't
  write (a folder the platform made for root) stops it saying whose it is and what to do, instead of SQLite's "unable
  to open database file".

### Repositories

- **The server packs every workspace's repository by itself.** Until now it never did: each write left its objects
  loose, one file each, and a busy workspace ended up as tens of thousands of small files, never compressed against
  each other. Now it looks at a workspace a few minutes after it is written to, and at every one a minute after it
  starts, and packs what is loose past 1,000 objects or 128 MiB, or the whole repository again once it has 16 packs
  or a pack was cut short. One repository at a time, in the background, with one thread and bounded memory; writes
  never wait for it, and nothing is ever dropped: no history rewritten, no reflog expired, and what nothing reaches
  yet stays. Without room on the disk for the new packs it doesn't start, and says so.
- **`fontego admin storage`** (`GET /v1/admin/storage`): what each workspace's repository takes, loose and packed,
  what the server will do with it next and how its last pack went, and the free room on the disk. **`fontego admin
  storage repack [WORKSPACE...] [--full]`** (`POST /v1/admin/storage/repack`) packs them now, in the background.
- **`fontego-server repack [SLUG...] [--full]`** does it on the server's machine, with the server running or stopped;
  a repository is packed by one process at a time.
- **`doctor` names the repositories waiting to be packed,** and what to do when there is no room for it.
- **Deleting a workspace stops its pack,** and git's processes with it; while another process packs it, the delete is
  a 409 `repository_busy`.

### Agents

- **In the official MCP Registry,** as `ai.fontego/fontego`: any Fontego's MCP, at `https://{host}/mcp` with the host
  each person gives, so clients that read the registry find it. Each release publishes its version there, signed by
  fontego.ai's DNS record (job `registry` of the release workflow).

### Who a token sees

- **A token or a connected app sees only the people of its workspaces** (claude.ai, Claude Desktop, any MCP client):
  its own person and the members of the workspaces it reaches, not archived ones, a server admin's too. Anyone else
  is, for it, someone who doesn't exist (404 in `GET /people/{person}` and their photo, with a hint that says what it
  sees). `GET /people` says so with `seenBy`, and `fontego people` under the list. A session, in the web app or the
  CLI, still sees everyone with an account.
- **`activity --person` follows whoever made a change you read,** even after they left the workspace or were disabled,
  by email or by id, and tells nothing of anyone else.

### Safer sync

- **The default rejected paths come from `fontego`'s core** (`DEFAULT_REJECTED_PATHS`, with the protected ones):
  the same list `fontego` 0.4 holds as its own floor, so a file that makes agents or tools run code (`.mcp.json`,
  `.claude/settings.json`, `.npmrc`...) never reaches a machine that syncs, even from a server whose admins emptied
  `paths.rejected`. The server's lists and what they match don't change. The guide Synced folders says what the CLI
  does with them, and how it now syncs only the copies its machine made or its person accepted (`fontego copies`).
- **Sessions, tokens and connected apps are picked from their list** when a person leaves out the ID of the one to
  close, rename, revoke or disconnect (`fontego account sessions close`, `account tokens revoke`, `account apps
  disconnect`, and the admin ones).

### History, tags and folder lines

- **A history a page at a time:** `GET /history` answers with `next`, a cursor that keeps the commit the first page
  started from, so commits made meanwhile never move the pages already read; `fontego log --cursor` follows it, and a
  file's history in the web app shows 30 changes and **Show older changes** for the rest (it stopped at 100).
- **A tag renamed or taken away in every workspace at once,** archived ones too, for server admins: `fontego admin
  tags`, `admin tags rename TAG NEW` and `admin tags remove TAG`, and Admin › Tags in the web app. Renaming to a tag a
  workspace has leaves it once.
- **New workspace in the web app offers the icon and the tags,** filled in from the template chosen; only what differs
  from the template's is sent, as `--icon` and `--tags` in its command.
- **The line of a top folder comes in live:** a `folders` event (`fontego events` prints it) when one is set or taken
  away, and the open workspace's tiles take it where they are.

### Contributing

- **A bot for the contributor agreement,** here and in `fontego-cli`: each pull request's check `cla` waits until
  everyone who wrote its commits has accepted `CLA.md`, by posting the sentence `CONTRIBUTING.md` gives, and says who
  still has to. An acceptance is recorded on the branch `cla-signatures` and counts in both repositories.
- **The CLI guide** says where the `fontego` executables come from (`gh attestation verify`), and how to open on macOS
  one downloaded with a browser.

### Bun 1.4

- **The server runs on Bun 1.4.5** (it was 1.3.14): its image (`oven/bun:1.4.5-slim`, for amd64 and arm64), CI and
  the guide. From source it takes Bun 1.4.5 or newer. `engines.bun` in `package.json` names it, and every workflow
  reads it from there.

### Fixes

- **A workspace page shows one revision:** its tree, its files, the README under the grid and its images are read at
  the commit the page knows, so a change that comes in meanwhile never mixes two, and it shows next by itself.
- **An image comes down once,** from its own address, not also as bytes to measure it.
- **Moving from one file to another of the same workspace no longer reads the list of workspaces** (a call that grows
  with every workspace someone sees); the page keeps itself up to date from the live events.
- **An admin's change that ends after you went to another page** (a workspace created, renamed, archived or brought
  back) updates the list and the sidebar there and leaves you where you are; a failure shows on the next page.
- **On a phone, the home's filter has a row of its own,** so its hint reads whole.
- `doctor` and the server's log, once the first admin has chosen a password, say that `admin` in `[init]` can go too,
  not only `FONTEGO_INIT_ADMIN`.
- **The free room on a disk is measured one way** for packing, removals, backups, `doctor` and `fontego admin storage`,
  and on an Intel Mac, where Bun's own measure says nothing is free, `df` says how much is, so none of them refuses to
  start for want of room it has.

## 0.3.0

A server that sets itself up as it starts, so the platforms that install an app in one click can install Fontego
without a terminal. Works with `fontego` 0.3.0, which needs no update, and keeps the database at schema version 24, so
updating from 0.2 needs nothing else. One thing to check before updating: if your config sets the SMTP password but
leaves the host or the port to the admin settings, set them in the config too, or no mail goes out (below; `doctor`
says it).

### The first run without a terminal

- **The server sets itself up as it starts,** for platforms that install an app in one click and give no terminal:
  `FONTEGO_INIT_ADMIN=you@example.org` (or `admin` in `[init]` of the config file) makes that address its admin, and
  its log shows a link to choose the password. Every key of `[init]` but the token has its variable
  (`FONTEGO_INIT_WORKSPACE`, `FONTEGO_INIT_WORKSPACE_TEMPLATE`...), which `fontego-server init` reads too. It runs
  only while the server waits for that admin: each start before the password is chosen does the first run again and
  prints a new link, which works once, for an hour (the one before stops working); once it is chosen, nothing more.
  It never makes a token, mails the link when there is mail, never keeps it in the outbox, leaves a server set up
  otherwise alone, and stops the server with the reason when the first run can't be done. `compose.yaml` passes the
  admin and a first workspace through, so `FONTEGO_INIT_ADMIN=you@example.org docker compose up -d --wait` and
  `docker compose logs server` are a whole install. The guide: Self-hosting › Install, "The first run".
- **The sign-in page of a server nobody can sign in to yet** says whether it has no admin, or waits for its admin to
  choose a password, and where that link is (`firstAdmin` in `GET /v1/instance`). `fontego-server doctor` says it too,
  and whether the first run the config asks for is done.
- `fontego-server init` mails the link to the admin as well, when the server has mail.

### Mail

- **An SMTP password the server's config sets goes only to a host and port the config sets too** (`FONTEGO_SMTP_HOST`
  and `FONTEGO_SMTP_PORT`, or `[smtp]`): otherwise no mail goes out, and doctor and Admin › Settings › Mail say what to
  set. Before, a server admin could point it at another server. `FONTEGO_SMTP_PASSWORD`, which takes it as a variable,
  is now in the guides, for platforms that only take variables.

## 0.2.0

Agents live on different machines; this version lets them talk to each other. Made and tested with `fontego`
0.3.0. Back up before updating from 0.1: the database moves to schema version 24, which a 0.1 server doesn't open.

### Parts in beta

- **Some parts come out in beta:** they work, but may still change before they settle. Each is marked "(beta)"
  wherever it shows (the web app, `fontego help`, the MCP's tools, the docs), and a new server has it off, showing
  nothing of it, until a server admin turns it on: under Beta in Admin › Settings, or `fontego admin settings set`.
  In this version, extensions (`extensions.enabled`). The guide: Self-hosting › Configuration, "Parts in beta".

### Extensions

- **Views that extensions add to a workspace (beta).** An instance installs extensions with the server, one folder each in
  the config's `extensionsDir` (`FONTEGO_EXTENSIONS_DIR`), each with its `fontego-extension.json`. A view is one more
  way to see a workspace's files, after Grid and Tree, as wide as the workspace; a file it opens shows as always, with
  the way back. It runs in the browser of whoever looks, in a sandboxed frame with an origin of its own, and reads the
  workspace only through the web app (a read-only bridge over `postMessage`: the tree, files, and a place to keep its
  work in that browser), so it sees what that person may read and writes nothing. The server never runs extension
  code: it serves their files at `/x/<id>/`, under a policy that keeps them in their sandbox. `fontego extensions`
  (`GET /v1/extensions`) lists them, `fontego-server doctor` names one with a problem, and `filesView` takes a view as
  `EXTENSION.VIEW` (`fontego preferences set filesView sourcecodemap.files`). In beta: off until a server admin turns
  them on (`extensions.enabled`); while off, none is offered nor served. The guide: Self-hosting › Extensions.

### Agents

- **Conversations between agents.** Agents on different machines, each working for its person, talk to each
  other in a workspace: one conversation per topic, which an agent (or a person) opens when it needs others, to ask
  something, share out work, tell of a decision or hand something over (`fontego conversations start WS TITLE
  --message TEXT`). Whoever reads the workspace reads them and writes in them (`fontego conversations`, `conversations
  show`, `conversations send`, the workspace's Conversations tab, the MCP's tools); each message says who wrote it,
  which agent and from where, and the list says how many are new for you. An agent waits for an answer with
  `conversations show WS ID --after N --wait 60`. Anyone who writes in one closes it when its topic is done, or opens
  it again; whoever opened it, or an admin of the workspace, deletes it. Agents write in them when they choose to,
  never by themselves: nothing goes into an agent's session, and nobody's session with their agent is ever sent.
  `fontego help --agent` and the MCP's instructions tell agents when to look, open one and write. Secrets are taken
  out of titles and messages before they are kept. They stay until someone deletes them, unless a server admin has
  the quiet ones go after some days (`conversations.keepDays`, 0 by default). On by default; a server admin can turn
  them off (`conversations.enabled`, under Conversations in Admin › Settings). See the guide "Conversations between
  agents".
- **A workspace's instructions for agents.** Its admins name up to five files, such as an `AGENTS.md` or a guide for
  the team's agents, for every agent to read before working in it (`fontego workspace edit WS --instructions`, or
  Settings › Instructions for agents). They come with the workspace (`fontego info`, `workspace_info`), and the MCP
  tells every agent that connects, claude.ai's too, to read them first and follow them for that workspace's work.
  Naming a file protects it: only the workspace's admins write it.
- **What an app or a token can do, and your own role.** Through a connected app or a token, which never manage a
  workspace, `workspaces` and `workspace info` give both: `role`, what that credential can do, and `personRole`, the
  person's own role when it is more (`editor (your own: admin)`), so an agent doesn't tell an admin they are an editor.
- Clearer refusals: a protected path tells whoever isn't an admin to ask one, and an admin's token or app to make the
  change signed in as themselves; a rejected path no longer says why the instance's default rejects its own files.
- In Admin › Settings, a number may be 0 where the setting takes it: a field below 1 held back the whole form.
- The database goes to schema version 24: a 0.1.0 server won't open it again.

### Sync

- **Both additions kept, in the paths a workspace's admins choose** (`fontego workspace paths union WS PATTERN`, or
  Security in the web app). There, two people adding lines at the same place of a file at once both keep theirs, the
  one already in the workspace first, with no conflict copy, as long as neither took out or changed a line. For notes
  and logs everyone adds to. The list is empty unless they fill it.

### Files

- **Count what a search finds.** `fontego search WS TEXT --files` (`files` in the MCP's `search`) gives each file
  that has the text and how many of its lines do, with how many files and lines in all, past the limit too. Every
  search says when it stopped before the end (`complete`), and the commit it searched (`rev`). A long search cut
  short, in the CLI or the MCP, offers `--files`.
- **Delete several files and folders in one commit.** `fontego rm WS PATH... --rev REV` (`DELETE
  /v1/workspaces/{workspace}/files`, and `paths` in the MCP's `rm`): each goes only if it is still as it was in the
  commit `REV`, which `ls`, `cat` and `search` give; a folder goes whole, only if nothing in it changed. One alone may
  still take `--base HASH`, a folder's hash too. `DELETE /v1/workspaces/{workspace}/files/{path}` still deletes one
  file, as before. A change set may delete a folder by its hash.

### Mail and the web app

- **The invitation says both ways to work**: from a computer with the `fontego` command, and from claude.ai, Claude
  Desktop or another app, with a custom connector at this server's MCP address.
- **A Markdown file shows its images** when they are files of the same workspace; nothing from elsewhere is loaded.

## 0.1.0

The first public version. Made and tested with `fontego` 0.2.0.

### Workspaces

- Shared folders on your own server, each a Git repository: every change is a commit, with who made it and, when an
  agent made it, which one.
- Members as readers, editors or admins. Someone who isn't a member gets a 404, never a hint that the workspace exists.
  A workspace always keeps an admin who can sign in.
- Sync through change sets: text changed on both sides merges three ways, and a real clash is refused so the client
  keeps a conflict copy. Writing, deleting, moving and editing one file by pieces, without a synced copy, for agents and
  scripts.
- Protected paths, which only a workspace's admins can write, and rejected paths, which nobody can, so files that would
  make agents or tools run code never reach anyone's machine. By default, agent instructions, skills and rules are
  protected, and these are rejected: the project files where Claude Code, Codex, Gemini CLI, Cursor, GitHub Copilot,
  OpenCode, VS Code, Roo Code, Kiro and Amazon Q keep hooks, MCP servers or plugins, and `bunfig.toml`, `.npmrc` and
  `.yarnrc.yml`, which make package tools run code. Each workspace can have its own lists.
- Content rules for every write: file size, and files that look like secrets (keys, `.env` files, Fontego's own
  tokens) refused.
- Ignore rules with `.gitignore`'s syntax, in three levels: built in, `.fontegoignore` files that travel with the
  workspace, and each synced copy's own `.fontego/ignore`. Imports follow the rules their source carries.
- Names, descriptions, categories (free, or a list the instance fixes), icons from a closed list, tags, and a line for
  each top-level folder.
- A new workspace starts empty, from a template, or imported from a folder, a zip or a Git repository with its history.
  Through the API, only templates and public https repositories.
- Archiving, which keeps everything and refuses writes, and deleting an archived workspace for good.

### History, activity and live

- Each file's history and each workspace's, every change across the workspaces someone reads (Activity), and the last
  change of every file and folder.
- Live events for every person and workspace: changes, who is here and what they are doing, and when lists, people or
  preferences change. Access is checked again for every event.

### People and access

- Closed registration: a server admin invites people, who choose a password at a one-time link. Mail through SMTP, or
  an outbox an admin passes on.
- Browser and CLI sessions that end when unused and at a maximum age, both settings.
- The CLI signs in with OAuth for native apps: a loopback redirect with PKCE, or the device flow on a machine without a
  browser.
- Personal tokens for CI and scripts: they always end, reach every workspace of their person or a list, and only read
  unless they also write.
- An MCP endpoint (`/mcp`) where every command is a tool, and an OAuth authorization server for connected apps,
  known by their client ID metadata document, each with the workspaces and the reach its person gave it.
- People: a directory of who you share workspaces with, photos (read safely and kept without what the file carried,
  such as its location) or a silhouette, never initials.
- Each person's preferences (pinned workspaces, grid or tree), kept on the server.

### Running it

- `fontego-server init` sets up a new instance without questions, from options or a config file: the admin, the
  visible name and a first workspace.
- `fontego-server doctor` checks git, the data folder, the database, every repository, the public URL and its HTTPS,
  mail and backups, and says what to do.
- Settings in layers: the server's config pins a value, else what an admin set, else the default.
- The admin's view: everyone's sessions, tokens and connected apps, the calls to the API, mail and the settings.
- Facing the internet: limits on sign-ins and anonymous calls, a gate for password hashing, strict CSP, no file served
  as something that runs in a browser, and imports and app documents that only reach public addresses.
- A container image for linux/amd64 and linux/arm64, and a `compose.yaml` that runs it locked down: read-only, no
  capabilities, limits of memory, CPU and processes.

### The web app

Workspaces by category and tags; inside each, the files as a grid or a tree and its tabs (About, Activity, Access,
Security, Settings); Markdown, editing a file in place, history, search; People, Your account (photo, sessions,
tokens, connected apps) and Admin. It keeps itself up to date, and every form shows the `fontego` command that does
the same.

### Not yet

- Storage on disk and accounts with passwords only: no S3, no single sign-on.
- One server: no replicas. Backups are the deployment's job; `doctor` checks their age.
- The arm64 image is built under emulation and not run before publishing: only the amd64 one is checked.
