# fontego-app

The Fontego server (`fontego-server`) and its web app.

Fontego is an open source, self-hostable platform to host shared folders (workspaces) with permissions, history and
sync, made so that each person works with their own agent. This repo is the server side. The `fontego` command and
`@fontego/core`, the contract shared with every client, live in `fontego-cli`.

## Principles

- **The core is content-agnostic.** The server knows folders, files, people, permissions, history and search; nothing
  about AGENTS.md, skills or agents. That belongs in templates and policies.
- **No company or brand in the code.** Fontego is the project's name. Each deployment sets the name its web app shows
  (`displayName`, "Fontego" by default).
- **Everything goes through the API** (`/v1`). The CLI, a future MCP server and the web app are all clients of it.
- **Anything the web app can do, the CLI can do too.** A new action in the web app isn't done until `fontego` has it.
  The only exception is proving who you are (a password, an invitation, authorizing a machine), which stays in the
  browser. Each operation says how the CLI reaches it (`cli` in its declaration): a command declared right there,
  which every CLI learns from `GET /v1/commands`; the built-in commands that use it (`sync`, `watch`...); or `exempt`
  with the reason. `server/test/operations.test.ts` fails if a declared command doesn't fit its route.
- **Permissions per workspace** (reader, editor, admin). Someone who isn't a member gets 404, not 403.
- **Swappable storage** behind `RepoStore` (`server/src/storage/types.ts`). The gate is the only writer. Only `git.ts`
  runs `git`, always plumbing on bare repositories, never working copies.
- **Licenses: this repo is AGPL v3, `fontego-cli` (with `core`) is Apache 2.0.** Code from `core` can be used here;
  never move code from here into `core` or the CLI, it would bring the AGPL with it.
- **Extensions live outside the server:** templates, policies, and programs that use the CLI or the API. Don't add
  a way to load third-party code inside the server without deciding its license first.
- **Copyright and contributions.** The copyright holder is Joel Kassim Moratalla, Fontego's creator: keep `NOTICE`
  and the copyright lines as they are. Don't merge a contribution from anyone else until they have accepted the
  contributor agreement (`CLA.md`).
- **English** for code, API, commands and docs.

## Layout

| Path | What |
|---|---|
| `server/src/http/` | `operation.ts` (what an operation declares: its route, access, input, CLI command and handler), `router.ts` (matching, authentication, access, validation, errors, access log), `manifest.ts` (`GET /v1` and `GET /v1/commands`, built from the operations) |
| `server/src/operations.ts` | Every operation, in one list |
| `server/src/<area>/` | One folder per area, each with its `operations.ts` and its data: `accounts/` (people, invitations, passwords, one-time links, tokens, `/me`), `sessions/` (browser and CLI sessions with their lifetime, and OAuth for the CLI in `oauth.ts`), `workspaces/` (workspaces, members, and the paths each protects or rejects in `paths.ts`), `files/` (tree, files, history, search, sync, change sets in `changes.ts`, writing, deleting and moving one file without a copy in `file-operations.ts`, every write through `write.ts`, live events in `events.ts`), `audit/` (access and change logs), `mail/` (SMTP through Nodemailer, or the outbox an admin passes on), `settings/` (the instance's settings, in layers: the server's config pins a value, else what an admin set, else the default), `admin/` (for server admins: everyone's sessions and tokens, every workspace, archiving and deleting workspaces, the activity, removing people and admin rights), `system/` (index, health, commands) |
| `server/src/context.ts`, `server.ts` | What every handler can use, and where it is built |
| `server/src/db/` | `database.ts` opens SQLite (people, tokens as SHA-256, workspaces, members, logs); `migrations.ts`, in order, only ever appended to |
| `server/src/storage/` | `types.ts` (the contract) and `git-disk.ts` (the "disk" adapter) |
| `server/src/policy.ts` | Content rules that apply everywhere (size, secrets) |
| `server/src/main.ts` | `fontego-server`: serve, init, admin-link, user, token, workspace, member, doctor |
| `server/src/web.ts` | Serves the web app, bundled on the first request |
| `web/` | The web app: browse workspaces (read-only for now), sign in with a password, accept an invitation, set a new password, connect the CLI, and the admin pages (`src/admin.ts`), which call the same `/v1/admin` routes as `fontego admin`. `index.html`, `app.css` and `src/` in dependency-free TypeScript. The session lives in an HttpOnly cookie; strict CSP, no inline styles or scripts (dynamic styles go through CSSOM); Markdown is built node by node, never with innerHTML |
| `core` → `../fontego-cli/core` | `@fontego/core`. It lives in `fontego-cli`; this link makes it part of this Bun workspace, so edits there show up here at once |
| `Dockerfile`, `compose.yaml` | The server in a container, data in the `/data` volume |
| `examples/demo/` | A sample workspace with made-up data (a fictional bakery), with a starter `.fontegoignore` (dependencies, caches, temporary and office lock files, local `.env` files) |

## How to work

```bash
# fontego-cli must sit next to this repo: core is a link to ../fontego-cli/core
bun install
bun test
bun run typecheck
FONTEGO_DATA_DIR=./data bun server/src/main.ts init you@example.org   # the admin, and a link to set their password (--token: also a token)
FONTEGO_DATA_DIR=./data bun server/src/main.ts serve                  # http://127.0.0.1:8740
docker compose up -d     # or: docker build --build-context fontego-cli=../fontego-cli -t fontego-server .
```

**Adding an operation** (an endpoint and its command): declare it with `operation()` in its area's `operations.ts`
(path relative to `/v1`, `{name}` or `{+name}` for a file path; `access`: `public`, `user`, `serverAdmin` or
`{ workspace: role }`; `query` and `body` as Zod schemas from `@fontego/core`, which also give the handler its types;
and `cli`). The router does authentication, access and validation before the handler runs, and logs the call.
Request schemas live in `core/src/schemas.ts` (in `fontego-cli`), so the server and the clients share them; take `z`
from `@fontego/core`, never from `zod` directly, so there is one copy of Zod.

**Accounts:** registration is closed. A server admin invites people (`fontego admin users invite`); each gets a
one-time link to set a password (Argon2id, at least 15 characters). Links carry their secret after `#`, so it never
reaches a server log, and only its SHA-256 is stored. Signing in and asking for a new password never say whether an
address has an account. `fontego-server admin-link EMAIL` prints a link when nobody can sign in or there is no mail.

**Sessions:** a browser or a CLI signs in to a session that ends when it goes unused for its `idleDays`, or at its
`maxDays` (30 and 90 by default, for both; they are settings, below). Lowering either shortens open sessions at once;
raising `maxDays` doesn't stretch a session past the maximum it opened with. Only hashes of their secrets are
stored: the browser's cookie, and the CLI's access token (one hour) and refresh token, which is swapped for a new one
on every use; a refresh token used twice closes the session. The CLI signs in with OAuth for native apps
(`sessions/oauth.ts`): an authorization code with PKCE and a loopback redirect, or the device flow (RFC 8628) on
machines without a browser. Only a signed-in browser can approve either. Tokens an admin creates are not sessions and
don't expire. A client may say which agent runs it (`fontego-agent` header); the access log and the commits note it,
as a label, not as trust.

**Settings** (`server/src/settings/`): the visible name, SMTP and session lifetimes. Each value comes from the first
of three places that has it: the server's config (a `FONTEGO_*` variable or the config file), which pins it and wins;
what a server admin set from the web or with `fontego admin settings set`, kept in the database and in effect at once;
or the default. `definitions.ts` lists them, with their variable and config-file key: `displayName`
(`FONTEGO_DISPLAY_NAME`), `smtp.host`, `.port`, `.secure`, `.user`, `.password`, `.from` (`FONTEGO_SMTP_*`,
`[smtp]`), `sessions.web.idleDays`, `.maxDays`, `sessions.cli.idleDays`, `.maxDays` (`FONTEGO_SESSIONS_WEB_IDLE_DAYS`...,
`[sessions.web]`, `[sessions.cli]`). The SMTP password can be set, never read back; `FONTEGO_SMTP_PASSWORD_FILE` keeps
it out of the database. A bad value in the config stops the server at start without printing it. Settings that need a
restart (address, port, data folder, public URL, storage, identity, file policy) stay in `config.ts`.

**Mail:** without SMTP nothing breaks: messages wait in `fontego admin mail outbox`, with their links, for a server
admin to pass on. The mailer reads the settings on every message, so a change applies to the next one.

**Protected and rejected paths** (`server/src/workspaces/paths.ts`): each workspace has a list of path patterns
only its admins can write (create, change, move or delete), and a list nobody can write, because such files would run
code on the machines of everyone who syncs. The server knows nothing of what they are: they are data, the workspace's
own lists or else the instance's (`paths.protected` and `paths.rejected` in the settings, whose defaults cover agent
instructions, skills and rules, and hook, MCP and plugin configs). Every write goes through the check, in
`files/changes.ts`, only for what would really change; a refusal is a 422 naming the path and the pattern, so sync
sets that file aside and sends the rest. A symlink also counts for what it would bring in below it. Rejected files are
never handed to sync, so one already in a workspace reaches nobody. A workspace's admins change its protected list;
its rejected list takes a server admin (`fontego workspace paths ...`). Patterns (`matchPath` in core): whole paths
from the top, `*` and `?` within a name, `**` for any number of folders, case ignored. Folders a protected symlink
points to need their own pattern: `.claude/skills` pointing to `.agents/skills` is why `**/.agents/**` is protected.

**Writing one file** (`fontego write`, `rm`, `mv`; `PUT` and `DELETE /files/{path}`, `POST /move`): for agents and
scripts without a synced copy. Each is a change set of one operation, through `files/write.ts` like every write, so
secrets, size, protected and rejected paths and archived workspaces all hold, and the change log notes the agent. An
edit names the version it starts from (`baseHash`, `--base`; without it a write only creates): text changed
elsewhere meanwhile is merged, a clash fails with 409 and writes nothing, and the hint says how to read it again.

**Archived workspaces:** a server admin can archive a workspace. It leaves everyone's lists and the router refuses
every write to it (409 `archived`): files, description and members stay as they were, and synced folders keep their
changes until it is brought back. Only an archived workspace can be deleted, for good, with its id typed again.

- The tests never touch real data: `startTestServer()` (`server/test/helpers.ts`) runs everything in a temporary
  folder.
- Bun 1.3.14, and git 2.38 or newer.
