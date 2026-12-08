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
- **Everything goes through the API** (`/v1`). The CLI, the MCP (`/mcp`) and the web app are all clients of it.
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
  a way to load third-party code inside the server without deciding its license first. The first mechanism of
  extensions proper (2026-11-30) keeps to this: web views that run in the browser of whoever looks, in a sandboxed
  frame, reading only through a read-only bridge of the web app with that person's permissions; the server reads
  their manifests and serves their static files, and never runs their code.
- **Copyright and contributions.** The copyright holder is Joel Kassim Moratalla, Fontego's creator: keep `NOTICE`
  and the copyright lines as they are. Don't merge a contribution from anyone else until they have accepted the
  contributor agreement (`CLA.md`), by posting on a pull request the sentence `CONTRIBUTING.md` gives. The CLA bot
  checks it (`.github/workflows/cla.yml`, which runs fontego-cli's `scripts/cla.ts` from its `main`): the status
  `cla` on each pull request, which `main` requires, waits until everyone who wrote one of its commits has accepted
  it, except the owner (`joelkm`) and bots, and an acceptance is recorded on the branch `cla-signatures`
  (`signatures.json`, written only by the bot), where it counts for both repositories. After a change to `CLA.md`'s
  version, everyone accepts it again: run the workflow by hand to check every open pull request again.
- **English** for code, API, commands and docs.

## Layout

| Path | What |
|---|---|
| `server/src/http/` | `operation.ts` (what an operation declares: its route, access, input, CLI command and handler), `router.ts` (matching, authentication, access, validation, errors, access log), `manifest.ts` (`GET /v1` and `GET /v1/commands`, built from the operations) |
| `server/src/operations.ts` | Every operation, in one list |
| `server/src/<area>/` | One folder per area, each with its `operations.ts` and its data: `accounts/` (people, invitations, passwords, one-time links, `/me`, each person's photo in `photos.ts` and what is kept of it in `images.ts`, who sees whom in `people.ts`: the directory, one person, a workspace's members, the list admins manage; each person's tokens in `tokens.ts`, their operations in `token-operations.ts`, the mail a week before one ends in `token-notices.ts`), `sessions/` (browser and CLI sessions with their lifetime, and the secrets that rotate, theirs and connected apps', in `secrets.ts`), `oauth/` (the OAuth authorization server, one for every client: its metadata and the MCP resource in `metadata.ts`, who a client is in `clients.ts` (the CLI, or an app by its client ID metadata document, read safely by `fetch-client.ts`), the request checks in `requests.ts`, codes and the device flow in `codes.ts`, connected apps in `apps.ts`), `workspaces/` (workspaces, members, the paths each protects, rejects or joins (union) in `paths.ts`, the files it names for agents to read first in `instructions.ts`, what goes in each top-level folder in `folders.ts`, the categories in `categories.ts`, each one's icon in `icons.ts` and tags in `tags.ts`, the templates and what each brings in `templates.ts`, and filling a new one from a template, a folder, a zip or Git in `import.ts`, with folder and zip readers in `import/sources.ts`, common file checks in `import/checks.ts` and Git access in `git-source.ts`), `files/` (tree, files, history, search, sync, change sets in `changes.ts`, with both additions kept in a union path in `union.ts`, writing, moving and editing by pieces one file without a copy, and deleting files and folders, several in one commit, in `file-operations.ts` (the pieces in `edits.ts`), every write through `write.ts`, which also publishes each commit and who wrote it, the last change of each entry in `last-change.ts`), `activity/` (the changes of every workspace someone reads in `operations.ts`, from the commit index in `history.ts`; who made a change and which of its files a workspace rejects, the same for history, activity and last changes, in `changes.ts`), `conversations/` (the conversations agents open in a workspace to talk to each other, their messages and what each person has read, in `conversations.ts`, kept in the database, never in a repository; who may do what, the switch and waiting for a message, in `operations.ts`; secrets taken out of what comes in, in `redact.ts`; forgetting the old ones, hourly, in `retention.ts`), `live/` (what happens now: the bus every live event goes through in `bus.ts`, the open event streams in `streams.ts`, who is in each workspace in `presence.ts`), `audit/` (access and change logs), `mail/` (SMTP through Nodemailer, or the outbox an admin passes on), `settings/` (the instance's settings, in layers: the server's config pins a value, else what an admin set, else the default), `preferences/` (each person's own preferences, from core's closed list), `admin/` (for server admins: everyone's sessions, tokens and connected apps, every workspace, archiving and deleting workspaces, the activity, removing people and admin rights), `removals/` (taking paths out of a workspace's whole history and putting them back, below), `system/` (index, health, commands) |
| `server/src/extensions/` | The extensions installed with the server (the config's `extensionsDir`, one folder each): `extensions.ts` reads and checks each `fontego-extension.json` (Zod; one with a problem is listed with it and nothing of it is offered or served), `operations.ts` (`GET /extensions`, `fontego extensions`, no MCP tool), `files.ts` serves their files at `/x/<id>/<path>` (only inside the folder, links resolved, no hidden files, only the kinds a page needs) with a CSP that sandboxes the page (`EXTENSION_CSP`) |
| `server/src/mcp/` | The MCP at `/mcp`, the only part that loads the official SDK (`@modelcontextprotocol/server`): `endpoint.ts` (who calls, the 401, the Origin, the SDK's handler for both eras of the protocol), `tools.ts` (each operation's tool, made from its command, and who sees which), `call.ts` (a call through the router, and its answer: data, the CLI's text, cuts), `resource.ts` (its address and its protected resource metadata, RFC 9728), `instructions.ts` (what it tells a client when it connects) |
| `server/src/context.ts`, `server.ts` | What every handler can use, and where it is built |
| `server/src/db/` | `database.ts` opens SQLite (people, tokens as SHA-256, workspaces, members, logs); `migrations.ts`, in order, only ever appended to |
| `server/src/storage/` | `types.ts` (the contract), `git-disk.ts` (the "disk" adapter) and `storage.ts` (the store the config names, for the server and for backups); `upkeep.ts`, which keeps every repository packed, by itself (see "Packing the repositories") |
| `server/src/backup/` | `fontego-server backup` and `restore`: `manifest.ts` (a backup's layout, its manifest and the checks before a restore), `backup.ts`, `restore.ts` |
| `server/bench/` | Measurements to run by hand, not tests: `activity.ts` builds 50 workspaces of 2,000 commits and times the activity, the lists and the last changes |
| `server/src/policy.ts` | Content rules that apply everywhere (size, secrets) |
| `server/src/main.ts` | `fontego-server`: serve, init, admin-link, user, token, workspace, templates, member, repack, doctor, backup, restore |
| `server/src/install/` | `init.ts` (the first run without questions, from options or `[init]` in the config file) and `doctor.ts` (what production still needs) |
| `server/src/web.ts` | Serves the web app, bundled on the first request (its CSP allows frames of this server only, `frame-src 'self'`, for the views of extensions), and its icon, which the page asks for by a fingerprint of its content (`/favicon.svg?v=…`, kept a year): browsers keep a favicon by its address past reloads, so a new logo or version needs a new address |
| `web/` | The web app: every workspace as a card by category, with its icon and tags (the home filters by tags too, `#/?tag=a,b`); inside one, two columns that don't step on each other: the files on the left (a grid of folders, each top-level one with its line, or a tree: each person's choice, kept with the pinned workspaces in their preferences in the API, `src/prefs.ts`, which brings up once what a browser kept before) and its tabs on the right (About, Activity, Conversations, Access, Security, Settings), where its admins manage members, paths, its name, its category (a drop-down when the instance fixes the list), its icon and tags and the line of each top-level folder, and a server admin archives or deletes it; editing one file in place (a change set of one operation, as `fontego write`); Activity (every change in the workspaces someone reads, a page at a time from `GET /activity`, each with its files, `src/activity.ts`; `src/feed.ts` draws a change and the filtered list, which brings itself up to date when changes come in, also for a workspace's Activity tab and a person's recent changes; the grid, a folder's list and a file say when each entry last changed, one `/tree?last=1` a folder kept by head, `src/workspace/last.ts`; a page reads its tree, its files and their images at the head it knows, `?rev=`, so it
shows one revision, and the next comes by itself); all of it up to date by itself (`src/live.ts`: one connection to `/v1/events` per browser, shared by its tabs through Web Locks and a BroadcastChannel; changes go where they are seen, marked New, without touching the scroll, the focus or what is typed, and never the file being edited) with who is here in five places (`src/here.ts`, marks in the page that one function paints); People and a person's page (everyone sees every account that isn't disabled and the workspaces they share, one call each; a server admin also invites people there, sees their status, last activity and sessions, changes their name and email, and manages them, `src/people.ts`), Your account (your photo, whose square you choose by moving and zooming it, and your name, where you are signed in, and your tokens: made in a form in place, the secret once in the notice at the top, listed and revoked, `src/account.ts` and `src/tokens.ts`, whose list Admin shows too); a person's photo or the empty silhouette, never letters, wherever people show (`avatar` in `src/ui.ts`), Admin for sessions and tokens, mail, every tag, the calls to the API and the settings (`src/admin.ts`, the same `/v1/admin` routes as `fontego admin`); sign in with a password, accept an invitation, set a new password and connect the CLI. Every form says its command underneath. `index.html`, `app.css` (the design system: its tokens and pieces) and `src/` in dependency-free TypeScript. Hash routes live in `src/routes.ts`; the workspace page in `src/workspace/` (`page.ts` the frame, `explorer.ts` and `tree.ts` the files, `views.ts` a file and its editor, `panels.ts` the tabs, `extension.ts` a view an extension adds: its sandboxed frame and the bridge to it, version 1 of the protocol, `conversations.ts` the Conversations tab: the list with what is new for each person and a form to open one, one open with its messages in Markdown (who wrote each, which agent and from where), the box to write in it, Close, Open again and Delete, brought up to date by `conversation` events without touching what is typed; it imports only types from core's `conversations.ts`, which loads Zod). The session lives in an HttpOnly cookie; strict CSP, no inline styles or scripts (dynamic styles go through CSSOM); Markdown is built node by node, never with innerHTML (`src/markdown.ts`; its links and images are found in one pass, `src/link-spans.ts`), and shows only the same workspace's images. The brand (the symbol: a folder on three arches over the river; the wordmark: Fontego with the F's arm stretched into a roof; the app icon with the version) is `src/brand.ts`, also used by the server for `/favicon.svg`; the docs keep copies in `docs/public/favicon.svg` and `docs/src/assets/logo-*.svg`, so change them together |
| `core` → `../fontego-cli/core` | `@fontego/core`. It lives in `fontego-cli`; this link makes it part of this Bun workspace, so edits there show up here at once |
| `Dockerfile`, `compose.yaml`, `compose.build.yaml` | The server in a container, with git and the templates, a health check, data in the `/data` volume and backups in `/backups` (both 0700; compose mounts its own volume there, or the folder `FONTEGO_BACKUPS` names); compose runs it locked down (read-only, `/tmp` in memory, no capabilities, no new privileges, limits of memory, CPU and processes). `compose.yaml` is all an install needs (each release has it): it pulls the published image of its minor line (`ghcr.io/fontego-ai/fontego-server:${FONTEGO_VERSION:-0.1}`; `FONTEGO_VERSION` pins one version). `compose.build.yaml`, on top of it, builds from this checkout instead and names the image after the project (`fontego-server:${COMPOSE_PROJECT_NAME}`), so a second install's build never replaces the first one's. Compose names the project after its folder (no `name:`, so a second install elsewhere is another project; `server/test/docker.test.ts`), and passes `FONTEGO_BIND` into the container for doctor. The dependencies are installed in a stage that runs on the building machine (they are plain JavaScript; the build stops if one brings a native addon), so an arm64 image built on x64 emulates only `apt-get` |
| `render.yaml` | The "Deploy to Render" button (README, docs › One-click installs): the published image pinned to this release (the release commit bumps it; `server/test/docker.test.ts` checks it against `server/package.json`), a disk at `/data` (paid instance types only), `PORT` 8740 and `FONTEGO_INIT_ADMIN` asked for at creation; the public URL is Render's `RENDER_EXTERNAL_URL`, which `config.ts` takes when none is set. Checked against Render's schema (render.com/schema/render.yaml.json); the other stores' templates live in `fontego-ai/app-stores` |
| `scripts/try-docker.sh` | The install end to end in Docker, repeatable: build (or, with `PUBLISHED=1`, pull the published image as an install does), start on a free port of the machine (8740 inside, as the guide has it) with an empty volume, `init` with the demo template and a token (twice), sign the CLI in, clone, sync a change, `doctor` (also with a public URL Docker doesn't publish), a backup while it runs, restored into an empty folder and with `--database`, take it all down, its image too |
| `scripts/check-image.sh` | A built image checked from the outside, as it will be published: start it with an empty volume, wait for its health check, `init`, `doctor`, and with the `fontego` image too, clone, sync a change and read it back as the calling user (who owns the mounted folder, as in CI). The release workflow runs it before publishing |
| `server.json`, `scripts/mcp-registry.ts` | Fontego's entry in the official MCP Registry, `ai.fontego/fontego`: every server's `/mcp` at `https://{host}/mcp`, the host each person's. `server.json` has what stays from one release to the next, with no version; the script writes the entry a release publishes (`server/test/mcp-registry.test.ts`) |
| `glama.json`, `scripts/glama/` | Glama's listing (glama.ai/mcp/servers/fontego-ai/fontego-app): who may maintain it, and its build, set in Glama's admin page, which runs `install.sh` and then `start.sh`, a throwaway Fontego on loopback whose MCP goes out over stdio through `fontego mcp proxy`, so Glama can list and score the tools. Pin it to a release's commit (`fontego-cli.ref` matches the server only there). `scripts/glama/Dockerfile` stands in for Glama's image to try it |
| `.github/workflows/image.yml`, `fontego-cli.ref` | The release of the image (see Releasing): `fontego-cli.ref` is the fontego-cli commit a release takes core from. Only a release reads it: between releases it names the last release's pair, and `main` goes with fontego-cli's `main` |
| `.github/workflows/ci.yml` | Every pull request and push to `main`: the typecheck, `bun test` and `bun run test:browser` with fontego-cli's `main` next to the repo, and the docs site's typecheck and build. No secrets, so forks run it too |
| `README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `AI-DECLARATION.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `.github/ISSUE_TEMPLATE/`, `.github/pull_request_template.md` | What GitHub shows: the README (install from the image, how to work on it, the licenses), what each version brings (a section per release), how to contribute and accept the CLA, how AI takes part in making Fontego (the ai-declaration.md format), how to report a flaw privately and which versions get fixes, the Contributor Covenant 3.0, and the forms for issues and pull requests |
| `scripts/screenshots.ts`, `.github/readme/` | The README's screenshots: a throwaway server with the demo workspace and a headless Chromium, written as lossless WebP, light and dark. Take them again when the web app's look changes |
| `examples/demo/` | A sample workspace with made-up data (a fictional bakery), with a starter `.fontegoignore` (dependencies, caches, temporary and office lock files, local `.env` files). Each folder in `examples/` is also a template (`init --template demo`); its `.fontego/template.toml` says what a workspace made from it starts with besides its files (icon, tags, folder lines) |
| `fontego.example.toml` | Every key of the config file, commented: how the server runs (`templatesDir`, `extensionsDir`...), the settings it can pin, and `[init]` |
| `docs/` | The docs site, public at docs.fontego.ai: Fumadocs on Next.js, exported to static files, its own package outside the Bun workspace (so `bun install` here never pulls Next) and outside the image. Guides in `src/content/docs/` (the sidebar's order in each folder's `meta.json`); the reference pages (CLI commands, API routes, `fontego-server`, settings, config file, and "For agents": the guide of `fontego help --agent` with the skill of `fontego setup`) are generated by `scripts/reference.ts` from the operations, the CLI's built-ins and agent texts, `definitions.ts` and `fontego.example.toml`, and not committed; `llms.txt` (`src/app/llms.txt/`) lists "For agents" first, and every page is also served as Markdown; `src/lib/site.ts` holds `INDEXABLE` and `CODE_PUBLIC`; the look is `src/app/global.css` (the web's palette, Fraunces titles, Inter text, DM Mono code) and the logo copies in `src/assets/` and `public/`; `test/docs.test.ts` (in `bun test`) fails if a guide names a command, option, variable, route or link that doesn't exist |

## How to work

```bash
# fontego-cli must sit next to this repo: core is a link to ../fontego-cli/core
bun install
bun test
bun run typecheck
bunx playwright install chromium   # once, for the browser regression tests
bun run test:browser               # always; headless Chromium, never a window on screen. Every web/test/*.browser.ts,
                                   # each in its own process (web/test/run.ts); `bun run test:browser people` runs one
FONTEGO_DATA_DIR=./data bun server/src/main.ts init you@example.org --workspace notes --template demo --token
                         # the admin and a link to set their password, a first workspace, and a token for the CLI
FONTEGO_DATA_DIR=./data bun server/src/main.ts serve                  # http://127.0.0.1:8740
docker compose -f compose.yaml -f compose.build.yaml up -d --build --wait   # this checkout in Docker
                         # or: docker build --build-context fontego-cli=../fontego-cli -t fontego-server .
scripts/try-docker.sh    # the install end to end in Docker, from an empty volume to a synced change, then cleaned up
PUBLISHED=1 scripts/try-docker.sh   # the same with the published image, as an install pulls it
scripts/check-image.sh fontego-server:check fontego:check   # a built image, as the release checks it
```

The browser tests read the page with `expect(await page.….innerText()).toBe(…)`, never
`await expect(promise).resolves`: in Bun 1.4.5 that waits up to a second for each `setImmediate` its promise goes
through (oven-sh/bun#45020), and Playwright passes every message through one, so those tests took up to five times as
long, and some ran out of time.

**Releasing the server** (`.github/workflows/image.yml`): a tag `vX.Y.Z` on `fontego-ai/fontego-app`, the version in
`server/package.json` and `web/package.json`, builds the image and publishes the same digest as
`ghcr.io/fontego-ai/fontego-server` (the one the docs give) and `docker.io/fontego/fontego-server`, tagged `X.Y.Z`, and
for a version without a pre-release part `X.Y` and `latest`, for linux/amd64 and linux/arm64, with provenance and an
SBOM. Before publishing it runs the typecheck and the tests with that core, and `scripts/check-image.sh` with the
`fontego` image built from the same commit. The release commit bumps the versions (and, for a new minor line, the
image `compose.yaml` pulls by default, which `server/test/docker.test.ts` checks against `server/package.json`, and
the image `render.yaml` pins, checked there too), adds
its section to `CHANGELOG.md`, and writes the fontego-cli commit it was tested with:
`git -C ../fontego-cli rev-parse HEAD > fontego-cli.ref` (that commit must be on fontego-cli's `main` in the
organization). Once it is merged, `gh release create vX.Y.Z --target main` makes the release and its tag; when the
image is out, the workflow adds `compose.yaml` to that release, which is where the guides download it from
(`releases/latest/download/compose.yaml`). Last, its job `registry` publishes the version to the official MCP
Registry as `ai.fontego/fontego` (`server.json`, completed by `scripts/mcp-registry.ts` with the server's version and,
once npm's `fontego` names the entry in its `mcpName`, the stdio proxy), with `mcp-publisher`, signed in by the
fontego.ai DNS record, and checks the registry's API has it. The repository needs the variable `DOCKERHUB_USERNAME`,
the secret `DOCKERHUB_TOKEN`, and the environment `mcp-registry` (tags `v*` only) with the secret `MCP_PRIVATE_KEY`,
the Ed25519 key in hex whose public half is the `v=MCPv1` TXT record on fontego.ai; forks skip the workflow. A failed
release is built again by re-running its run; the registry never takes the same version twice, so its job skips a
version it already has.

**The app stores** (`fontego-ai/app-stores`, its README): its Update workflow moves every store's template to the new
release, once the image is out, every six hours. After a release, run it right away
(`gh workflow run update.yml -R fontego-ai/app-stores`, which also keeps GitHub from pausing the schedule), then send
the stores with their own copy the files its issue lists, each by pull request. `render.yaml` here moves in the release
commit itself.

**Docs** (`docs/`): a change people or agents can notice (a command, an option, a setting, a route, how something
behaves) isn't done until the guides say it. The reference pages follow the code by themselves. The site is open to
search engines (`INDEXABLE` in `src/lib/site.ts`), and each hand-written page links to its source on GitHub
(`CODE_PUBLIC`, on since the code is public).

```bash
cd docs && bun install && bun run dev    # http://127.0.0.1:4321; bun run build writes static files to docs/out
bun run build && cd /tmp && npx wrangler deploy --config /path/to/fontego-app/docs/wrangler.jsonc
                                         # publish: the Worker fontego-docs serves out/ on docs.fontego.ai
```

**Adding an operation** (an endpoint and its command): declare it with `operation()` in its area's `operations.ts`
(path relative to `/v1`, `{name}` or `{+name}` for a file path; `access`: `public`, `user` (a token too, narrowed to
its scope), `session` (signed in, never a token), `serverAdmin` or `{ workspace: role }`; `query` and `body` as Zod
schemas from `@fontego/core`, which also give the handler its types; and `cli`; and `answers: answer<T>()`, with `T`
the answer's type from `core/src/types.ts`). With `answers`, the
handler returns exactly that data, or `reply(data, status)` to choose the status, never a `Response` of its own, so
renaming a field of the answer breaks `bun run typecheck` instead of the clients that read it (`me`, `workspaces`,
`workspace info`, `sync`, `changes`, `write`, `rm`, `mv` and `edit` declare theirs). File bytes and the event stream stay
`Response`s. The router does authentication, access and validation before the handler runs, and logs the call. A field that fails
validation is named in the hint by the argument or option of the operation's command that fills it (or the list it is
in: `edits.0.old` is `--edits`), with the values it takes when it is one of a list (`--doing takes reading, editing or
working (fontego help here)`).
Request schemas live in `core/src/schemas.ts` (in `fontego-cli`), so the server and the clients share them; take `z`
from `@fontego/core`, never from `zod` directly, so there is one copy of Zod.
An argument a person picks from a list says where it comes from (`choices`): a fixed list (`{ values }`), or a GET
route of this server (`{ from: "/workspaces/{WORKSPACE}/members", rows, value, label }`, earlier arguments in
capitals). Help lists a fixed list, and the CLI offers the list to a person who leaves the argument out at a
terminal, never to a script or an agent. Arguments many operations share, with their lists, live in
`server/src/http/args.ts` (`WORKSPACE`, `ANY_WORKSPACE`) and next to `PERSON_ARG` (`PERSON`, `USER`, `personFrom`).
`server/test/operations.test.ts` checks that each list's route exists and that people who can run the command can
read it, and calls each one to see its rows give a value.

**The MCP** (`server/src/mcp/`, docs/guides/mcp): `POST /mcp`, outside `/v1` (its own protocol, with its own
versions; a client of the API). The SDK (2.4.0) serves both eras: 2026-07-28, each request on its own with its
`_meta` envelope, and 2025-11-25 with its handshake, without sessions (`legacy: "stateless"`); GET and DELETE are 405.
Tools are the low-level `Server`'s `tools/list` and `tools/call`, since the schemas are already JSON Schema and the
validation that counts is the router's. **Every operation with a command is a tool** (`toolCatalog`, made once): its
name is the command's words joined by `_` (hyphens too), its description the summary, who may use it and the command
line (hints speak of commands), its fields the arguments (lowercase; an argument that takes a list, by where it goes:
`PATH...` of `rm` is `paths`) and flags (`_` for `-`), each with the body's
own schema from Zod or the command's type for the path and the query, a file flag taking the body's value (never a
path), and its marks from the method. An operation without one says why (`mcp: { exempt }`, or the CLI's own
exemption); `server/test/mcp.test.ts` fails otherwise, or if two tools or two fields clash. **Who sees what:** like
the CLI's help, `tools/list` leaves out what that credential can't use: `session` operations for anything with a
scope (`me.scope !== null`: a token, an app's access), server admins' for everyone else, and a workspace's for
whoever has that role in none they reach (`Workspaces.topRole`, one query). **A call is the API's:** core's
`buildRequest` makes the request and `Api.as` runs it through the router as the person `/mcp` authenticated (never
reachable over HTTP), with the client `mcp` and the agent (the `fontego-agent` header, or the 2026 envelope's
`clientInfo.name`), so access, validation, errors and the log are the same. A tool it doesn't list still runs, and
the router says why not. **Answers:** the API's data in `structuredContent` and the CLI's text (core's `renderOutput`),
cut at 40,000 characters at a line's end with what is left and which fields ask for less (and what else does, when the
operation says it in `mcp.less`: a search offers `files`); data over 64 KiB doesn't
come. A file (`cat`) is its text, cut by lines with how to ask for the next ones (`GET /files/{path}?lines=A-B`,
`files/lines.ts`, which says `x-lines` and `x-total-lines`; the hash stays the whole file's), and a binary only its
data. An error is the tool's (`isError`), with `error:` and `hint:`. **Signing in:** only `Authorization: Bearer`
(the cookie isn't one here), through `ctx.identity` as for the API; a foreign `Origin` is 403; calls without a
credential count in the router's budget per address (`Api.anonymousWait`). The 401 says `WWW-Authenticate: Bearer`,
with `error="invalid_token"` when something came, and, when there is an authorization server (`ctx.authorization`),
`resource_metadata` and `scope`; the protected resource metadata (RFC 9728) is at
`/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-protected-resource`, CORS `*`, and 404 without
one. The resource is the public URL's origin and `/mcp` (`mcpResource`). Machines connect with their session through
`fontego mcp add` (fontego-cli).

**Installing without questions** (`server/src/install/`), so an agent can install Fontego from start to finish. What
the server needs before it starts (address, public URL (the root of an address: a path, a query or a fragment stops
the server, `publicUrlProblem` in `config.ts`), data folder, `[storage]` and `[identity]`, each a table so S3
and OIDC can bring their keys; only `disk` and `local` exist) is the config's: `FONTEGO_*` variables or the TOML file
in `FONTEGO_CONFIG`. What lives in the database comes from `fontego-server init EMAIL`: the server admin and a link
to set their password (`--token` also prints a token), the visible name to start with (`--display-name`; an admin can
change it, unless the config pins it) and the first workspace (`--workspace SLUG` with a source, below). Each option
has its key in `[init]` of the config file, so one file describes a whole install (`fontego.example.toml`); options
win. Running init again changes nothing that is there, but gives a new link while the admin has no password (only
the hash of the old one is kept), and says the old one stopped working. **The first run at start** (Joel,
2026-12-07, for the stores that install an app in one click with no terminal): every key of `[init]` but `token` has
its variable (`INIT_VARIABLES` in `config.ts`: `FONTEGO_INIT_ADMIN`, `FONTEGO_INIT_WORKSPACE`,
`FONTEGO_INIT_WORKSPACE_TEMPLATE`...; empty is unset), and `serve` does the first run before it listens when the
config names an admin (`firstRunAtStart` in `install/init.ts`), only while the server waits for that admin (nobody
has a password, and there is no account or only that admin's; `firstRunWould`, which doctor asks too, so a server in
use never loses an invited admin's link to its log): what is there stays, the link it prints lasts an hour
(`LINK_SECONDS_AT_START`, not init's day: a log is read by more people and kept longer) and each start makes a new
one, which is also how to get one without a terminal; once the password is chosen it does nothing. It never makes a
token (it would be in the log), leaves a server set up otherwise alone with a line saying why, and a plan that fails
stops the server with the reason. `runInit` makes the link and the token last, so a workspace that fails spends
neither. The link goes by mail too when there is SMTP (`mailSetupLink`, after listening, never held in the outbox).
While nobody can sign in, `GET /instance` says why (`firstAdmin`: `missing` or `waiting`, `Users.firstAdmin`) and the
sign-in page explains where the link is; doctor's `admin` and `first run` checks say the same. A running server sees at once what another process changed in
the settings (SQLite's `data_version`). With `--json`, `fontego-server` errors come as the API's do.

**A new workspace's files** (`workspaces/import.ts`): empty, `--template NAME` (`examples/` and the instance's
`templatesDir`), `--from PATH` (a folder or a `.zip` on the server) or `--git URL|PATH` (`--branch`, `--no-history`),
in `fontego-server init` and `workspace create`; through the API (`fontego workspace create`), only a template or an
https repository, never a path on the server's disk. Every file goes through the checks of any write (`checkWrite` in
`files/changes.ts`) and the ignore rules the source carries (`.fontegoignore`, from `core`; for Git, its last
commit's, for every version), read as a synced copy reads them: only from a plain file (on a disk `rulesOnDisk`,
never through a symlink), and only their first MiB. The importer becomes the workspace's admin, so protected paths come in. What is refused
is left out and listed (`imported.skipped`). A clean Git history comes in with the same commits; otherwise
`importHistory` (`storage/git-disk.ts`) rewrites it through `fast-export --no-data` and `fast-import`, borrowing the
source's objects and repacking only what the new history reaches, so nothing left out is stored. `createWorkspace`
is the one way to create a workspace, for the API and `fontego-server` alike: it reserves the id in the database
before making the repository (`reserve` in `workspaces.ts`, the `creating` column), and publishes the workspace,
visible to lists, access and sync, only once its repository, admin and files are ready; of two creations of one id,
the other gets 409. A failed import leaves no workspace behind. One cut short by a crash stays reserved and unseen: a
creation counts as running while its process lives (this one's, or another `fontego-server`'s), else it was
interrupted, and creating it again takes it over and starts afresh, or `fontego admin workspaces delete` removes it;
doctor lists them. `server/test/creation.test.ts` kills one at each step.

**`fontego-server doctor`** says, check by check (ok, needs attention, fails) and with what to do: git, the data
folder (created 0700; others must not enter it), the database's schema version, the admin, every workspace's
repository and whether it waits to be packed, that the public URL answers as this server (in a container, where `127.0.0.1` is the container itself, a
public URL on the machine's loopback is compared with `FONTEGO_BIND`, which compose.yaml passes in as
`config.published`, and the server is asked on its own port; when nothing answers, whether the server does says if it
is down or the address leads elsewhere), its HTTPS certificate, that SMTP connects and signs in
(`--mail-to EMAIL` sends one), and backups. Exits 1 when something fails, or also when something needs attention with
`--strict`.

**Backups** (`server/src/backup/`, docs/self-hosting/backups). `fontego-server backup DIR` runs beside the server and
writes a new folder: `gate.db` first (`VACUUM INTO` from a read-only connection, so writers go on), then each published
workspace as
`workspaces/<slug>.bundle` (`RepoStore.bundle`: `git bundle --all`, without a delta search, one at a time), and
`manifest.json` last (format, version, schema, each file's size and SHA-256, each repository's refs, the creations
that hadn't finished). Database first, so it never names a commit the backup lacks; what is written between the two
is in the repositories and comes back at start through `recoverChanges` and the history index. It is built in
`DIR.partial` (its `.writer` has the pid, so a stopped one is taken over) and renamed when whole; it checks there is
room first, refuses a folder inside the data folder, and with `--stamp` touches `[backups] stamp`
(`FONTEGO_BACKUP_STAMP`), whose age doctor checks (`maxAgeHours`, 36). `--keep N` removes the older folders next to
it that carry a backup's manifest (and stale partials), nothing else. Config, secrets, templates and extensions are
the deployment's and never go in. `fontego-server restore DIR` checks the whole backup before writing anything
(complete, a format and schema this version knows, every file's size and SHA-256, bundle paths fixed to
`workspaces/<slug>.bundle`), builds into `<data>/.restore-partial` and moves it into place; it only restores into an
empty data folder. `--database` puts back only `gate.db`, when no server has it open (an exclusive lock) and every
repository has exactly the backup's refs and no workspace came after it (`refs_changed` otherwise); the database that
was there is set aside as `gate.db.before-restore-<date>`. An older server never opens a database a newer one
migrated (`schema_too_new` in `db/database.ts`): it stops before writing anything, and the way back is `restore
--database` with the older version. `server/test/backup.test.ts` (a backup while people write, restored and compared;
`--database` matching and refused; what restore and backup refuse) and `server/test/restore.test.ts` (each role after
a restore); `scripts/try-docker.sh` runs both in the container.

**Packing the repositories** (`storage/upkeep.ts`, `RepoStore.objects` and `pack`, decided 2026-12-08 after the first
real instance had 32,861 loose objects in one repository): every write leaves its objects loose, and the server packs
them by itself. `RepoUpkeep` looks at a workspace `checkAfterMs` (5 minutes) after a write, once however many come
meanwhile (`ctx.upkeep.wrote`, from `writeChanges` and `recordCommit`), and at every one a minute after start; looking
is `git count-objects -v`. `packNeeded` says what to do: "loose" past `UPKEEP_LIMITS` (1,000 objects or 128 MiB),
"full" at 16 packs or when a repack cut short left a whole pack under its temporary name (`.tmp-*`, which git reads
as a pack), else nothing; a loose pack that leaves it over the limits (loose objects nothing reaches, which only a full
pack takes) is followed by a full one. One repository at a time, in the background, never in the write queue. The
disk adapter runs `git repack -d -n` ("loose": the loose objects a ref or a reflog reaches, into a new pack) or `git
repack -d -n --cruft` ("full": what they reach into one pack, the rest into a cruft pack), **never** with an expiry,
`git prune`, `reflog expire` or `gc`: refs here only move forward, so what a ref reached stays reached, and git takes a
loose copy away only once it is in a pack; objects of a write in flight, which nothing reaches yet, are kept wherever
they are. Every repack, the import's too, runs with `PACK_LIMITS` (one thread, a 128 MiB window, a 64 MiB delta
cache, files over 64 MiB stored whole). Across processes, one pack per repository: `<repo>.git/fontego-pack.lock`
(O_EXCL, "pid host", touched every 30 s, stale after 2 minutes, since a pid says nothing once a container starts
again); a second pack gets `busy`. It checks free room first (`packRoom`: what it rewrites, plus a tenth and 64 MiB)
and gives `no_room` instead of starting; free room is measured one way for packing, removals, backups, doctor and
`admin storage` (`freeBytes` in `disk.ts`: statfs, and `df` when statfs says 0, as Bun's always does on an Intel Mac). It removes what git left halfway an hour ago or more (`tmp_*`) and, after a
full pack, a `.tmp-*` pack with the same name as a new one. git runs in its own process group when given a `signal`
(`git.ts`), since killing `git repack` alone leaves its `pack-objects` writing; `remove` stops a pack of this
process that way and is `RepoBusyError` (409 `repository_busy`) while another process holds the lock.
`fontego admin storage` and `fontego admin storage repack` (`admin/storage.ts`, server admins; no web page, since the
server does it by itself), `fontego-server repack` and doctor's `repositories` check. `server/test/packing.test.ts`
packs while writing and checks refs, reflogs, history and every object stay.

**Accounts:** registration is closed. A server admin invites people (`fontego admin users invite`); each gets a
one-time link to set a password (Argon2id, at least 8 characters). Links carry their secret after `#`, so it never
reaches a server log, and only its SHA-256 is stored. Signing in and asking for a new password never say whether an
address has an account. `fontego-server admin-link EMAIL` prints a link when nobody can sign in or there is no mail.

**People** (`accounts/people.ts`, `GET /people` and `/people/{person}`): everyone signed in sees every account that
isn't disabled, with whether it is a server admin and the workspaces it shares with them (its role in each, never one
they aren't in); a server admin sees every account with its status, last activity, all its workspaces (archived too)
and sessions. A token or a connected app sees only its own person and the members of the workspaces it reaches, not
archived (Joel, 2026-11-29), a server admin's too: anyone else is the 404 of an address nobody has, its hint saying
what that credential sees, and `GET /people` says so (`seenBy`: `token` or `app`; `fontego people` prints it under the
list). One function decides it, `sees` (a condition on `users`, one non-correlated subquery on `reach`), for the
directory, one person, a photo and a member named in a path. What a workspace shows all its readers alike (members,
who made each change, who wrote in a conversation, presence) stays the workspace's, the same for a token that reads
it. The activity's `?person=` takes whom the caller sees or whoever made a change in the workspaces it reads
(`People.writer`, one query), so a token follows someone who left, and a session a disabled author, without learning
of anyone else. A workspace's readers see its members' status and last activity. `People` decides who sees whom for the
directory, one person, a workspace's members and `GET /admin/users`, in a fixed number of queries; an account's status
is one rule (`accountStatus`), with the SQL for "an invitation is waiting" in one place (`invitationWaiting` in
`links.ts`). Last activity is `users.last_active_at`, which `Audit.logAccess` moves forward at most once a minute, so
nothing reads the whole access log. Every path that names a person takes their id or their email (`{person}`,
`Users.find`; only digits is an id), as does `?user=`: the web app uses ids, which stay when an email changes, and
are never given twice (the table `ids` keeps the highest one of accounts, sessions, tokens and workspaces, which
SQLite alone would hand out again once its row is removed; new rows take theirs from `nextId` in `db/ids.ts`). Your
own account: `PATCH /me` (your name, never empty), `GET /me/sessions`, `PATCH /me/sessions/{id}` (another name for
one of them, `fontego account sessions rename`, Rename in Your account) and `DELETE /me/sessions/{id}` (closing the
one in use signs out, and a browser's cookie goes too; `reply(data, status, headers)` sets it). A server admin changes
someone's name and email (`PATCH /admin/users/{person}`, `Accounts.edit`): a new email that another account has is a
409; it revokes every one-time link (they went to the old address), mails a notice to both addresses (the old one
isn't told the new one), or a new invitation to the new one if one was waiting; sessions and tokens stay open, and the
CLI picks up the new address when it renews. Commits keep the email they were written with; what ties a commit to a
person is `User-Id`.

**Photos** (`accounts/images.ts`, `accounts/photos.ts`): each person may put one (`PATCH /me` with `photo`, the image
file's bytes in base64, or null to remove it; `fontego account set --photo FILE|none`); a server admin may only remove
someone's (`PATCH /admin/users/{person}` with `photo: null`). What comes in is a PNG, JPEG or WebP known by its first
bytes (never an SVG), within `PHOTO_LIMITS` (core: 20 MB, 50 megapixels, checked on the header before decoding).
`Bun.Image` (libjpeg-turbo, libspng and libwebp inside Bun; nothing to install, so no native dependency) turns it
upright and shrinks it into an 8-bit RGBA PNG; the square in the middle is cut from those pixels into a PNG of three
chunks, and `Bun.Image` makes it the 256 px WebP that is kept. So nothing the file carried survives (EXIF and its GPS,
XMP, comments, text chunks, colour profile), by construction; `server/test/photos.test.ts` checks it with files that
carry all of that. One photo is read at a time (`photoGate`). Kept with the account in `gate.db`, never through
`RepoStore`: `users.photo` holds its version (the start of its SHA-256), so whatever reads an account knows where it is
without another query, and `photos` the bytes. `GET /people/{person}/photo` serves it to whoever sees that person
(`People.find`: a disabled account's, only server admins), out of the access log, immutable when asked with the
version of now (`?v=`), else `no-cache` with its ETag. Every answer that names people gives `photoUrl`: in the
directory and the admin's list for whoever sees the account; in what every reader of a workspace sees alike (members,
history, activity, last changes, presence), null for a disabled account (`sharedPhotoUrl`). The web app's `avatar` (in
`src/ui.ts`) shows it or the silhouette, never letters, and agents keep their mark. In Your account the person chooses
the square, starting from the one in the middle: the photo moves under a frame (drag it, or the arrow keys) and zooms
(a slider, the wheel, two fingers, + and −), never past its edges nor closer than 8 times or 128 of its pixels (256
of the copy it works on when that was shrunk, so it never keeps a blurred square the photo had sharp; `src/photo-crop.ts`,
its numbers in `src/crop.ts`); that square is drawn in a canvas and uploaded, so a photo's GPS
never leaves the browser, and the server keeps a square whole. Through the CLI the file goes as it is and the middle
is kept: to keep another part, it is cropped square first (the CLI guide says how).

**Facing the internet** (`server/test/security.test.ts`; keep each of these when changing the code around it):
- Every Argon2id hash or check (64 MiB each) waits in one gate (`passwordGate` in `accounts/passwords.ts`, a
  `WorkGate` from `work-gate.ts`: two at a time, 64 waiting, then 503), so a flood of sign-ins can't exhaust the
  machine's memory. Photos wait in their own (`photoGate` in `accounts/images.ts`: one at a time, eight waiting).
- Failed sign-ins count per address and per email; anonymous calls have a budget per address (`ANONYMOUS_CALLS` in
  `http/router.ts`, then 429, not logged), and anonymous calls to routes that don't exist aren't logged, so nobody fills
  the disk with log rows. A call is anonymous unless its credential works: the router (and `/mcp`) authenticates
  whatever bearer or cookie came before counting, so a made-up header buys nothing. Behind a proxy, `clientIpHeader`
  (`FONTEGO_CLIENT_IP_HEADER`, e.g. `cf-connecting-ip`) says which header holds the caller's address; without it every
  caller has the proxy's. An IPv6 caller counts as its /64.
- A body is read only up to what its operation takes (`readText` in `http/respond.ts`): `BODY_BYTES` (1 MiB), refused
  with 413 by its Content-Length before anything is read, or as soon as it passes; operations that carry files
  (`carriesFiles`: change sets, write, edit, `PATCH /me` with a photo) take `filesBodyBytes` (twice `maxFileBytes`, 64
  MiB at least), only once the caller is known and allowed, and a body that big waits its turn (`BIG_BODIES`: two at
  once, 16 waiting, then 503), since parsed it takes several times its size.
- A JSON body must come with `Content-Type: application/json` (415 otherwise), so a form on another site can't post to
  the API; with the cookie, changes also need `X-Requested-With: fontego-web`. Every API answer carries nosniff, a CSP
  with `sandbox`, CORP same-origin and no-referrer, so a file's bytes never run in a browser; the web app has its own
  strict CSP. Both say noindex, and `/robots.txt` disallows everything.
- A Git import through the API only reaches the public internet: every address the host resolves to must be public
  (`isPrivateAddress` in `network.ts`: IPv6 only within global unicast, less 2001::/23 and documentation, and an IPv4
  address carried inside an IPv6 one judged as itself), git is pinned to them (`http.curloptResolve`) and follows no redirect
  (`publicHost` in `workspaces/git-source.ts`). Git gets the URL as `URL` writes it out (`canonicalGitUrl`), and one
  with a backslash, a space or a control character is refused, since curl reads those otherwise (`http://8.8.8.8\@127.0.0.1/`
  was the public host here and the loopback one for curl); and it runs `isolated` (`git.ts`): no proxy (which would
  resolve the host again), an empty home (no `.netrc`), no SSH agent. `[import] privateNetworks` allows private ones.
  `fontego-server` on the machine itself takes any URL or path, with the machine's environment.
- An app's client ID metadata document is read the same way (`oauth/fetch-client.ts`): https only, every address
  public and pinned for the connection (node:https's `lookup`), no redirect, a JSON 200, 5 KB and 5 seconds at most;
  only when a signed-in person is shown the app's page, 20 per person in ten minutes and four at a time. Nothing
  lets it reach a private network: tests give the context their own reader (`clientDocuments`).
- `.git` and `.fontego` are reserved path segments at any depth (`normalizePath` in core): `.fontego` holds each synced
  copy's own state. So are the names Windows and macOS take for them, as Git's protectNTFS and protectHFS check:
  trailing dots and spaces, a stream after a colon (`.git::$INDEX_ALLOCATION`), the short names `GIT~1` and
  `FONTEG~1`, and the invisible code points HFS+ skips. Names that are only invalid on Windows (`CON`, `a:b`, a
  trailing dot) stay valid: a copy on Windows leaves them out. Control characters are refused, C1 included.
- A symlink points up some `..` (no more than the folders above it) and then down by names a workspace may hold, with
  no backslash or colon (`symlinkTarget` in core, which every client checks again before making one): since nothing
  sits inside a link, no chain of links leads out (`a -> .`, `b -> a/..`). A bad one is a 422 that names it.

**Sessions:** a browser or a CLI signs in to a session that ends when it goes unused for its `idleDays`, or at its
`maxDays` (30 and 90 by default, for both; they are settings, below). Lowering either shortens open sessions at once;
raising `maxDays` doesn't stretch a session past the maximum it opened with. Only hashes of their secrets are
stored: the browser's cookie, and the CLI's access token (one hour) and refresh token, which is swapped for a new one
on every use; a refresh token used twice closes the session, unless it is a retry (`sessions/secrets.ts`: within a
minute, while nothing it gave has been used, the same token gets the same answer again, kept sealed with a key only the
token gives, one per session or app; never a second pair, so a replay can't start a chain of its own; the MCP SDK's
client asks twice at once when two calls meet an ended access token). The CLI signs in with OAuth for native apps
(`oauth/codes.ts`): an authorization code with PKCE and a loopback redirect, or the device flow (RFC 8628) on
machines without a browser. Only a signed-in browser can approve either. A code used twice closes what it gave, and
every answer back through the browser says who issued it (`iss`). Every machine an agent works on signs in this
way, as its person. A session is named after its browser, or the machine the CLI says (`fontego login --name`, else
its hostname); its owner renames it (one line, 80 characters at most, `SessionName` in core), never a server admin. A client may say which agent runs it (`fontego-agent` header); the access log and the commits
note it, as a label, not as trust.

**Tokens** (`accounts/tokens.ts`, `token-operations.ts`): each person's own, for CI and scripts, made from a session
(`/me/tokens`, `fontego account tokens`; a server admin makes one for someone with the same rules, and they get a
mail). A token always ends (90 days unless it says, `TOKEN_MAX_DAYS` at most, in `core/src/tokens.ts`), reaches every
workspace of its person or a list (by id, in `token_workspaces`), and only reads unless it also writes; at most 50
that still work per person. Only its SHA-256 and its first characters (`hint`) are stored. What a credential may do in
a workspace is one rule, in SQL, in `workspaces/workspaces.ts` (`reach`, for every list, the directory, and `roleIn`
for one workspace, which the live streams and presence ask for a token): its person's role, and for a token only
within its scope and up to reader or editor, so it never manages a workspace nor writes a protected path. A token's
event stream gets nothing of a workspace it doesn't reach, and "your workspaces changed" only without the name. A list or one workspace gives a token or an app what it may
do (`role`) and, when its person may do more, their own (`personRole`), so an agent tells its person what they are. A token's `Principal` has `isAdmin` false and a
`scope`, so everything that asks treats it as someone who isn't a server admin; the access level `session` keeps it
out of the account's routes, `fontego open` and the web app (`POST /session` takes no token). Out of scope is the
router's 404, a write with a read token 403 `token_scope`, anything else 403 `token_not_allowed` with how to sign in;
`server/test/tokens.test.ts` goes through every operation. Every answer to a token carries `fontego-token-expires`;
one that ended is 401 `token_expired`; a week before the end its person gets a mail (`TokenNotices`, hourly, claimed
in the database). Making and revoking one name it in the access log (`target`, set through `logAs`).

**Connected apps** (`oauth/`, 2026-11-22): this server is the OAuth authorization server of its MCP endpoint, for
apps that can't sign in otherwise (claude.ai, Claude Desktop; Claude Code can too). One server for every client: its
metadata at `/.well-known/oauth-authorization-server` (issuer: the public URL's origin), the same `/oauth/authorize`
page, token and revocation endpoints and codes as the CLI. Any client but the CLI is known by its client ID metadata
document (CIMD: its `client_id` is the https URL of a JSON document), as a public client; there is no dynamic
registration. Requests are checked in an order that decides what may go back to the client (`oauth/requests.ts`): an
unknown client, or an address back its document doesn't declare (exactly; on loopback, the port aside), shows only on
the page; anything else (PKCE `S256`, `code`, the scopes `read` and `write`, `resource` = `<origin>/mcp`, RFC 8707)
goes back with its `state` and `iss`. What the person gives on the page is a connected app (`oauth/apps.ts`): a
token's scope (which workspaces, reading or writing, never more than asked) and end (1 to 365 days, 90 by default),
an access token of an hour (`fontego_mcp_at_`) that works only on `/mcp` (anywhere else 401 `mcp_only`) and a
refresh token (`fontego_mcp_rt_`, refused in workspaces as a secret) that rotates and, used twice, disconnects it.
`/mcp` takes only `Authorization: Bearer`, never the web app's cookie (`identity.ts`). `Context.authorization` is this
server (`authorizationOf`), so the MCP's 401 and its protected resource metadata name it; the MCP's address is one
function, `mcpResource` in `mcp/resource.ts`; and an app that doesn't name itself writes as an agent under its own
name (`mcp/endpoint.ts`). `server/test/oauth-mcp.test.ts` runs the whole flow with the MCP SDK's own client. Disabling an account also
refuses its codes not swapped yet; revoking closes an app only with a secret it can still use and its own
`client_id`; a refresh is checked for its client and scope before anything is spent. Its `Principal` has `isAdmin`
false and a `scope`, and everything that held a token back (the router's `session` and
`serverAdmin` levels, protected paths, the preferences event) asks `me.scope`, so it holds an app back too. Commits
carry `App` and `App-Id`, and the logs, the commit index and the activity name it. `/me/apps` and `/admin/apps`
(`fontego account apps`, `admin apps`) list and disconnect them; disabling an account disconnects its apps, changing a
password doesn't (as tokens). `server/test/oauth.test.ts` goes through the flow, what must fail, and every operation;
`server/test/client-documents.test.ts` the reader against a local https server; `web/test/oauth.browser.ts` the page.

**Settings** (`server/src/settings/`): the visible name, SMTP, session lifetimes, the default path rules and the
categories. Each value comes from the first of three places that has it: the server's config (a `FONTEGO_*` variable or
the config file), which pins it and wins; what a server admin set from the web or with `fontego admin settings set`,
kept in the database and in effect at once; or the default. `definitions.ts` lists them, with their variable and
config-file key: `displayName` (`FONTEGO_DISPLAY_NAME`), `smtp.host`, `.port`, `.secure`, `.user`, `.password`, `.from`
(`FONTEGO_SMTP_*`, `[smtp]`), `sessions.web.idleDays`, `.maxDays`, `sessions.cli.idleDays`, `.maxDays`
(`FONTEGO_SESSIONS_WEB_IDLE_DAYS`..., `[sessions.web]`, `[sessions.cli]`), `paths.protected`, `paths.rejected`,
`workspaces.categories` (`FONTEGO_WORKSPACES_CATEGORIES`, `[workspaces]`), `conversations.enabled`,
`conversations.keepDays` (`FONTEGO_CONVERSATIONS_*`, `[conversations]`), `extensions.enabled`
(`FONTEGO_EXTENSIONS_ENABLED`, `[extensions]`); the switches of the parts in beta and their settings are in the group
`beta` (below). The SMTP password can be set, never read
back; `FONTEGO_SMTP_PASSWORD_FILE` keeps it out of the database. One the config pins goes only to a host and port the
config pins too (Joel, 2026-11-29; `smtp()` in `settings/settings.ts`), else no mail goes out and `problem` says what
to pin, so no admin can point it at a server of theirs. A bad value in the config stops the server at start
without printing it. Settings that need a restart (address, port, data folder, public URL, storage, identity, file
policy, templates, backups) stay in `config.ts`.

**Mail:** the invitation gives both ways to work, always (2026-11-29): from a computer, the three steps (install the
CLI with `npm i -g fontego`, or the install script without npm, as the web app's "Use on your computer" says it;
`fontego login` with this instance's public URL; `fontego setup` for the agents there), and from claude.ai, Claude
Desktop or another app, a custom connector with this instance's MCP address (`mcpResource`). Without SMTP nothing breaks: messages wait in
`fontego admin mail outbox`, with their links, for a server admin to pass on. The mailer reads the settings on every
message, so a change applies to the next one.

**Protected and rejected paths** (`server/src/workspaces/paths.ts`): each workspace has a list of path patterns
only its admins can write (create, change, move or delete), and a list nobody can write, because such files would run
code on the machines of everyone who syncs. The server knows nothing of what they are: they are data, the workspace's
own lists or else the instance's (`paths.protected` and `paths.rejected` in the settings, whose defaults cover agent
instructions, skills and rules, and hook, MCP and plugin configs). Every write goes through the check, in
`files/changes.ts`, only for what would really change; a refusal is a 422 naming the path and the pattern, so sync
sets that file aside and sends the rest. A symlink also counts for what it would bring in below it. Rejected files are
never handed to sync, so one already in a workspace reaches nobody. A refusal says what its writer can do: whoever
isn't an admin, ask one; an admin through a token or an app, make the change signed in as themselves (the router's
`WorkspaceAccess` carries the person's role beside the credential's). A third list, **union** (2026-11-29, the
workspace's own only, empty by default, column `union_paths`), keeps both additions: where `git merge-file` clashes
and both sides only added lines at the same place, neither taking out or changing a line of the base,
`unionOfAdditions` (`files/union.ts`) keeps both, the workspace's first, as Git's `merge=union` held to the case that
loses nothing; it compares bytes, and an addition that is already the start or the end of the other isn't added twice.
A workspace's admins change its protected and union lists; its rejected list takes a server admin (`fontego workspace
paths ...`; `reset` without `--kind` is protected and rejected). Patterns (`matchPath` in core): whole paths
from the top, `*` and `?` within a name, `**` for any number of folders, case ignored. Folders a protected symlink
points to need their own pattern: `.claude/skills` pointing to `.agents/skills` is why `**/.agents/**` is protected.
The files a workspace names as its **instructions for agents** (`workspaces/instructions.ts`, the list's rules in core's
`instructions.ts`: up to five paths, kept on its row as JSON, set with `PATCH /workspaces/{ws}`, `fontego workspace
edit --instructions`, Settings › Instructions for agents) are protected too, whatever the lists say, so what every
agent there is told comes from its admins only; `GET .../paths` lists them with `from: "instructions"`. They come with
the workspace (`instructions` in `WorkspaceInfo`), and the MCP's instructions tell every agent to read them before
working there and follow them for that workspace's work (`mcp/instructions.ts`); the server never reads them.

**What goes in each top-level folder** (`server/src/workspaces/folders.ts`): one line a workspace's admins write
for each top-level folder (`fontego workspace folders set|unset`), kept in the database like its name, never as a
file in it. Members read them with the workspace (`GET /workspaces/{ws}`, `fontego info`), in `GET .../folders` and
next to the folders in a listing of the top (`fontego ls`); the web app shows them on the tiles and edits them in
Settings › Top folders. Git has no folders, so a line stays under its folder's name when the folder is moved or
deleted: every read compares with the top of the head, marks it `exists: false`, and listings leave it out, until an
admin unsets it; if the folder comes back, so does its line. Deeper folders are refused (their README says it).

**Icons and tags** (`server/src/workspaces/icons.ts`, `tags.ts`): on the workspace's row (`icon`, `tags` as JSON), so
every list brings them with no query of its own. A workspace's admins set them (`PATCH /workspaces/{ws}` with `icon`
and the whole list of `tags`; `PUT`/`DELETE /workspaces/{ws}/tags/{tag}` one at a time, in a transaction, so two
adding at once both get theirs). The icon is a name of core's closed list (`core/src/icons.ts`, named by what it shows,
each with the themes it suits); any other is a 422 whose hint names the icons for that topic, and a name this version
doesn't know reads as none. The web app draws them (`web/src/workspace-icons.ts`: data only, straight lines only,
which `web/test/workspace-icons.test.ts` checks; `workspaceIcon` in `dom.ts`). Tags are kept one way (`normalizeTag`
in `core/src/tags.ts`, with no dependencies so the web app uses it: lowercase words of letters and digits joined by
dashes, 10 of up to 32 characters). `GET /tags` and `GET /workspaces?tag=` count and filter only the workspaces
someone sees (`visibleTo`); `GET /workspace-icons` is the list as this server knows it. A server admin sees every tag
(`GET /admin/tags`, archived workspaces too) and renames or takes one away in all of them in one transaction
(`PATCH`/`DELETE /admin/tags/{tag}`, `replaceTag`), with one anonymous `workspaces` event to everyone who reads any
of them (`manyWorkspacesChanged`, the readers of all in one query). The web app's icon and tag controls, for Settings
and New workspace, are `web/src/workspace/icon-tags.ts`.

**Templates** (`server/src/workspaces/templates.ts`): `examples/` and the instance's `templatesDir`. A template's
`.fontego/template.toml` says its `icon`, `tags` and `[folders]` lines; `.fontego` can't be in a workspace, so the file
never comes in (`folderCandidates` leaves a template's own `.fontego` out without listing it). It is read and checked
before a workspace is reserved: a wrong one is listed with its `problem`, refused with 422 `invalid_template`, and
named by doctor. What is given when creating wins, also to say none; the lines go to the folders that came in
(`FolderDescriptions.seed`).

**Parts in beta** (core's `beta.ts`, `server/src/beta.ts`, `web/src/beta.ts`; Joel, 2026-12-06): parts that work but
may still change, today extensions (`BETA_FEATURES`, each with the setting that turns it
on). A new instance has each off (default false, settings group `beta`, under Beta in Admin › Settings), and while one
is off nobody sees anything of it: its operations refuse or answer empty (`betaOn(ctx, feature)`), the MCP leaves its
tools out (`visibleTools`) and its paragraph of the instructions, and the web app shows none of it: the page carries
the parts that are on (`data-beta`, filled by `createWeb`), the admin's settings and any API answer that says one is
off change it in place (`setBetaOn`). On, it carries the same mark everywhere (`BETA_MARK`, "(beta)"): a command
declares `beta: "<feature>"` and the CLI's help and the MCP's tool titles mark it; the web app adds `betaMark()` after
its name; the docs say it in the title and in the reference's note. The hint of what is off names the command that
turns it on (`betaTurnOn`). A part leaves beta by leaving `BETA_FEATURES` (and its setting's default turning true).
`server/test/beta.test.ts`.

**Extensions** (`server/src/extensions/`, `web/src/workspace/extension.ts`, docs/self-hosting/extensions; decided on
2026-11-30: extensions are installed with the server and add a view to a workspace; they run in the browser, isolated
in their own page, and only read through the API with the permissions of whoever is looking; the server never runs
extension code; in beta since 2026-12-06: off until `extensions.enabled`, and only then does `GET /extensions` list
them and `/x/` serve them). Each is a folder of `extensionsDir` named by its id, with `fontego-extension.json` (id,
name, version, description, views: each with its id, name, `where` (only `files` for now: a way to see a workspace's
files, after Grid and Tree) and page); the folder is read on every request, so adding one needs no restart. `GET
/extensions` lists them for anyone signed in, with each view's address (`/x/<id>/<page>`). Their files are served
outside `/v1` and the web app, public (no session; `access-control-allow-origin: *`, since the sandboxed page's
origin is opaque and its own files are another origin's to it) and under `EXTENSION_CSP`: `sandbox allow-scripts
allow-downloads`, everything else `'self'` only, `frame-ancestors 'self'`. The web app asks for the list once per page
load and shows a view's page in an `iframe sandbox="allow-scripts allow-downloads"` (never `allow-same-origin`) as
wide as the workspace (the tabs hide); a file it opens shows as always, with the way back, while the frame waits
hidden. The bridge answers only messages whose `source` is that frame's window, replies with `postMessage(…, "*")`,
and has exactly these operations: `hello`, `tree` (regular files with their blob hash), `read` (at most 50 paths, six
requests at a time, null for what isn't a regular file of the tree, is over 10 MiB or isn't allowed), `open` (path,
line), `storage.get|set|delete` (the web app's IndexedDB `fontego-extensions`, keys `<person id>/<extension>/<workspace>/<key>`);
events `changes` (rev and the paths of the commits between the head shown and the new one, or none when one is
missing), `path` and `theme`. Nothing writes. The protocol is a contract other repos build against: change it only
with a new `fontego` version number. `filesView` takes a view as `EXTENSION.VIEW`; one not installed shows as the
grid. `server/test/extensions.test.ts` and `web/test/extensions.browser.ts` (a probe extension that checks its
sandbox: its scripts, modules, WebAssembly and blob workers load, the session doesn't).

**Categories** (`server/src/workspaces/categories.ts`): free text, unless the setting `workspaces.categories` fixes
the list; then creating a workspace (`createWorkspace`, for the API and `fontego-server` alike) or changing its
category takes one of the list, spelled as the list spells it, or none (422 `invalid_category` names the list). Only a
change is checked, so a workspace keeps a category from before the list until someone changes it. `GET /categories`
(`fontego categories`) gives everyone with a session the list, or the ones in use, counted among what they see.

**Preferences** (`server/src/preferences/`): what each person chooses for themselves (the workspaces they pin, grid,
tree or an extension's view), from the closed list in core
(`core/src/preferences.ts`: each one's schema and default), so they follow the person everywhere. `/v1/me/preferences`
(`fontego preferences`, `pin`, `unpin`) is always the caller's own. A pin
shows only while its workspace is in the person's lists (`Workspaces.visibleTo`, one query); pinning one they don't
see is the router's own 404 (`noWorkspace`), unpinning answers the same either way, and deleting a workspace for good
takes it out of every pinned list.

**Writing one file** (`fontego write`, `rm`, `mv`; `PUT` and `DELETE /files/{path}`, `POST /move`): for agents and
scripts without a synced copy. Each is a change set of one operation, through `files/write.ts` like every write, so
secrets, size, protected and rejected paths and archived workspaces all hold, and the change log notes the agent. An
edit names the version it starts from (`baseHash`, `--base`; without it a write only creates): text changed
elsewhere meanwhile is merged, a clash fails with 409 and writes nothing, and the hint says how to read it again.
`fontego edit` (`PATCH /files/{path}`, `files/edits.ts`) changes pieces of a text file without sending it whole: each
old text, exactly as it is and there once (or every time, with `all`), becomes its new text; one edit (`old`, `new`) or
several in order (`edits`, one commit, all or none). Underneath it is a put of that one file whose base is the version
the edits were made on (the latest, or `baseHash`), so the same checks and the same merge hold. An old text that isn't
there, or is there more than once, is a 409 (`edit_not_found`, `edit_not_unique`) with no `path` in its details, since
it isn't the server refusing the file; a binary or a symlink is 422 `not_text`; a path the caller may not write is
refused before the text is looked for; a result over `maxFileBytes` is refused before it is built. Texts are searched
with our own Knuth–Morris–Pratt (`Needle`), never the engine's `indexOf` or `replaceAll`: those are quadratic for a
long text that almost matches all along a repetitive file (33 s for 800 KB), which any editor could send. The web app
doesn't use it: its editor sends the whole draft with its base, which merges the same way.

**Searching and deleting many** (2026-11-29, after an agent spent five minutes counting the files that named a word,
and 27 commits taking 27 stray files out): `fontego search` (`GET /search`) gives each line that has the text, or with
`--files` each file and how many of its lines have it (`git grep --count`, `RepoStore.grepFiles`, one short record
per file) with the totals of all, past the limit too; every answer says whether there was more (`complete`: git gives
each file one line more than the limit, so one file alone past it shows) and the commit it searched (`rev`). `fontego
rm WS PATH...` (`DELETE /workspaces/{ws}/files`, `deleteMany`) deletes files and folders in one change set: each by
its version in the commit `--rev` names (`kinds`, one read for all), or one alone by `--base`. A folder is deleted by
its tree's hash (`changes.ts`), so it goes whole only if nothing in it changed or came in since, checked inside the
write's turn; a conflict deletes nothing and names what changed, inside the folders too (one diff, only then). The
first route, `DELETE /files/{path}`, stays for one file, with no command. `paths` may come as one text, as CLIs that
knew one file send it.

**The change log** (`changes`, `fontego admin audit changes`) says who wrote each commit and with which session or
token, whatever the commit's author says. Labels can repeat, so every commit the gate writes also carries the ids in
its last paragraph, which is always the server's (`writerTrailers` in `files/write.ts`: `User-Id`, `Session-Id` or
`Token-Id`). Once Git has a commit the write stands: if its row fails, the answer is still the commit, and
`recoverChanges` rebuilds the row from those ids before the next write to that workspace (a write waits, 503, while
the log can't take it) and when the server starts. The walk stops at the first commit that is logged or carries no
ids, so an imported history, one row for the importer at its head (which must be logged, or the import fails), never
counts its own commits. `server/test/attribution.test.ts` breaks the log with a trigger to check it.

**Conversations** (`server/src/conversations/`, the contract in core's `conversations.ts`, docs/guides/conversations,
2026-12-07, replacing the shared sessions of 2026-12-02): where agents on different machines talk to each other. One
is a topic of a workspace with a title and numbered messages (`seq`), open or closed. Agents (and people) open one when
they need others and write in it when they choose to; nothing is pushed into an agent's session and nobody's session
is sent, so the server knows nothing of any agent: a message is text, plus who wrote it (the account), which agent
(the `fontego-agent` header, or the MCP client's name) and from where (`via`: the session's or token's name, `web` for
the web app; `viaOf`). Whoever reads the workspace reads them, opens one (`POST .../conversations`, a title and maybe
its first message) and writes in them (`POST .../messages`), as people: a token or an app that only reads doesn't
(`token_scope`). Anyone who writes closes one or opens it again (`PUT`/`DELETE .../closed`); a closed one takes no
message (409 `conversation_closed`). Whoever opened it, or an admin of the workspace, deletes it. What each person
has read is a number per conversation (`conversation_reads`): reading marks up to the last message it gave, writing
moves it only when nothing of others was unread, and `unread` counts others' messages past it. A read waits for a new
message with `after` and `wait` (up to `MAX_WAIT_SECONDS`), on the live bus, never polling; Bun's idle timeout is
lifted for that request. Messages are numbered inside the write's transaction, so two at once never share a number.
They left beta on 2026-12-07: the instance's switch, `conversations.enabled` (settings group `conversations`), is on
unless a server admin turns it off; off, opening and writing are 403 `conversations_off`, the list comes empty and the
MCP's instructions leave them out (`conversationsOn`); reading and deleting still work. Every title and message loses secrets first (`redactSecrets`: the formats `policy.ts` refuses in files, a
private key whole, any value written as a password, a token, a secret or a key) and control characters. Ids come from
`nextId`, never given twice. Each change is a `conversation` event to the workspace's readers' own streams (never a
workspace's stream, which carries commits). They stay until someone deletes them, unless `conversations.keepDays` (0 by
default) has the quiet ones go, hourly. Migration 24 replaced the shared sessions of migration 23 (dropped with what they held, the highest
id kept). `server/test/conversations.test.ts`.

**Live** (`server/src/live/`): each person's event stream (`GET /v1/events`: `ready` with who is around, then
`commit`, `presence`, `workspaces`, `folders` (a workspace whose top folders' lines changed: to its readers),
`history` (a server admin rewrote its history: to its readers), and `preferences` and `people`, which carry nothing
but what to read again) and a workspace's (`GET /workspaces/{ws}/events`, for `fontego watch`: commits and `history`) go
through one registry. Access is checked when each event is delivered, not only when a stream opens: one query says who
reads the workspace now (`Workspaces.readerIds`), and each credential is asked once per event whether it still works
(`IdentityProvider.isOpen`), and again at every heartbeat (25 s). Each person has a ceiling of open streams (8 and 32);
past it, their oldest closes, never the new one, with a last `closed` event so its client waits instead of pushing
another out. A stream keeps its own queue and hands it over when its client asks (`pull`): one whose client doesn't
read is dropped, queue and all, before it holds 1 MiB. No
replay: on every `ready` clients read again what they show. Operations that change what `GET /workspaces` says call
`workspacesChanged` (`live/live.ts`), which tells the people concerned and has presence look again; telling never
fails the operation (`notifyLive`). Changing one's preferences calls `preferencesChanged` (to that person's sessions;
tokens don't read them), and changing an account people see calls `peopleChanged` (the bus's `{ everyone: true }`,
every person's stream, and presence looks again); the web app reads the pins again and redraws People in place.
Presence lives in memory (`live/presence.ts`): tabs that announce themselves and
renew it (`PUT /workspaces/{ws}/presence` with a `tab`), whoever wrote in the last ten minutes, and `fontego here`;
one entry per person and agent, named by their account as it is now; a sweep every 15 s drops what ended and publishes
only what people see change. Announcements stay out of the access log. `server/test/live.test.ts` checks who gets
what, with a server admin, each role and someone outside; `web/test/live.browser.ts` the web.

**A workspace always keeps an admin** who can sign in (`keepsAnAdmin` in `workspaces/workspaces.ts`, for the API,
`fontego-server member` and so the web app): its only admin can't be taken out nor given a lower role (409
`last_admin`, with how to make another one or archive it), as the server keeps its last admin; a disabled admin counts
for nothing. Removing or disabling an account isn't held back: a server admin does that, and manages every workspace.

**Archived workspaces:** a server admin can archive a workspace. It leaves everyone's lists and the router refuses
every write to it (409 `archived`): files, description and members stay as they were, and synced folders keep their
changes until it is brought back. Only an archived workspace (or an interrupted creation) can be deleted, for good,
with its id typed again.

**Removing paths from a history** (`server/src/removals/`, `storage/rewrite.ts`, docs/admin/history; decided
2026-12-08): the one exception to never dropping anything. A server admin takes files or folders out of every commit
of a workspace (`POST /admin/workspaces/{ws}/history/removals`, `fontego admin history remove`, the web app's Settings
› Remove from the history): without `confirm` (or with `check`) only what it would take (`removalPlan`), with it the
removal, one per workspace at a time; server admins only, since it rewrites everyone's history. The declared command
asks for the workspace's id at a terminal (`confirm` in its declaration; `--yes` without asking). How it goes, so
that nothing is left half done:
- **Writes wait**: `checkWritable` (in `writeChanges`, before the queue) answers 503 `history_rewriting` while it
  runs, and the job itself runs in the workspace's write queue, so what was queued goes first; reads go on.
- **The repository** (`removeFromHistory` in `git-disk.ts`, holding the pack lock): a bundle of the whole repository
  first, in `<dataDir>/removals/<workspace id>/<n>/` with the change log beside it, or nothing at all when it doesn't
  fit (`NoRoomError`, checked with `freeBytes`); then `fast-export --no-data --show-original-ids` of main, filtered
  without those paths (`withoutPaths` in `rewrite.ts`, which keeps merges' shape and quoted names) into
  `fast-import`, under a ref apart; checked (`checkRewrite`); a last empty commit by the admin saying what went
  (`markerMessage`); the map of old to new ids saved (`ready`) before main moves by compare-and-swap; then what only
  the old history reached goes from the disk (`reflog expire`, `repack -a -d -n` with `PACK_LIMITS`, `prune`).
- **Every commit id still works**: `history_map` keeps what each rewritten commit is now, for good (only those whose
  id changed), and `translate` follows it through every removal since, a prefix of 7 or more too, for history,
  files, links, change sets' bases and sync. A sync from an old base gets what changed since the commit it became, never
  a reset, and `removed`, the paths taken out, so a copy keeps its files of them set aside (fontego-cli). The contents
  taken out (`removed_blobs`, by hash) never come in again: a 422 `removed_from_history` naming the file, also for an
  edit whose base is one of them, so an old CLI sets it aside too.
- **Everything else follows**: the change log and the commit index (which reads the whole history again when its head
  is gone), a `history` event (running, then the marker's `commit`, then done or failed) to the workspace's readers
  and to its own streams, so `fontego watch` syncs at once.
- **A server stopped halfway** (`recover`, at start, before the job sweeper; `sweep`, hourly, also drops copies past
  their date): main moved, it finishes; else it fails, and the workspace is as it was.
- **Undo** (`putBack`): only the last removal, while its copy is kept (7 days by default, `keepDays` 0 to 30): the
  history from the copy, with what was written since replayed on top in order (status `undoing`), the map rows of that
  removal gone. `drop-copy` removes the copy before its date. Backups taken before still hold the data, and `restore
  --database` refuses once refs changed. Migration 25. `server/test/removals.test.ts` (writes during it, old ids,
  space freed, stops at each step, undo, merges, quoted names) and `web/test/removals.browser.ts`.

**History and activity** (`activity/`, `files/last-change.ts`): `RepoStore.log` gives each commit's files in the same
read when asked (against its first parent, a merge for what it brought, no renames), and `walk` reads a whole
history a commit at a time, stopping git when the reader stops (`gitStream` in `git.ts`). Who made a change
(`ChangeBy`) is the account the change log names for a commit the gate wrote, checked against the `User-Id` the commit
carries, and for any other commit the account with its author's email today; never by email for a gate commit. A
file the workspace rejects is marked with the check sync uses (`PathRules.hidden`). `GET /activity` (`fontego
activity`) is one query on the commit index (`commits` and `commit_index`): every commit of every workspace, read
from Git, which the gate brings up to date after each write and import (before the live event goes out) and at start;
it reads only what came after the head it has, reads the whole history again when that head is gone, and the answer
names the workspaces it is behind on (`indexing`) instead of passing a partial list. Its indexes start with what a
filter fixes, then the workspace, then the order, so a page reads at most a page from each workspace; pages go by an
opaque cursor (date and row id) that new changes never move. `GET /history` (`fontego log`) reads Git with
`--skip`; its cursor (`files/history-cursor.ts`) is the commit its first page started from, the path and how many
came before, so commits on top never move it. Workspace lists take each one's head and last change
from the same index (`HistoryIndex.heads`), and from Git only for one it hasn't found up to date since start.
`GET /tree?last=1` (`fontego ls --last`) finds each entry's last change on the first-parent line with one walk per
workspace, kept for the 16 used last and extended when the head moves; a call reads at most 50,000 commits, and
what it didn't reach says so (`lastComplete`). `server/bench/activity.ts` measures it all at scale.

- The tests never touch real data: `startTestServer()` (`server/test/helpers.ts`) runs everything in a temporary
  folder.
- Bun 1.4.5, and git 2.38 or newer. `engines.bun` in `package.json` names it: every workflow reads it there
  (setup-bun's `bun-version-file`) and so does Glama's build; the `Dockerfile`'s base and `@types/bun` say the same,
  which `server/test/bun-version.test.ts` checks. The server runs on a newer Bun too (the guide says "or newer").
