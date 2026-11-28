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
  browser.
- **Permissions per workspace** (reader, editor, admin). Someone who isn't a member gets 404, not 403.
- **Swappable storage** behind `RepoStore` (`server/src/storage/types.ts`). The gate is the only writer. Only `git.ts`
  runs `git`, always plumbing on bare repositories, never working copies.
- **English** for code, API, commands and docs.

## Layout

| Path | What |
|---|---|
| `server/src/api.ts` | HTTP routes and access checks |
| `server/src/changes.ts` | Change sets: whole files plus `baseHash`, merge, conflicts, write queue |
| `server/src/storage/` | `types.ts` (the contract) and `git-disk.ts` (the "disk" adapter) |
| `server/src/db.ts` | The gate's SQLite: people, tokens (only their SHA-256), workspaces, members, logs |
| `server/src/policy.ts` | Content rules that apply everywhere (size, secrets) |
| `server/src/main.ts` | `fontego-server`: serve, init, user, token, workspace, member, doctor |
| `server/src/web.ts` | Serves the web app, bundled on the first request |
| `web/` | The web app (read-only for now): `index.html`, `app.css` and `src/` in dependency-free TypeScript. The session lives in an HttpOnly cookie; strict CSP, no inline styles or scripts (dynamic styles go through CSSOM); Markdown is built node by node, never with innerHTML |
| `core` → `../fontego-cli/core` | `@fontego/core`. It lives in `fontego-cli`; this link makes it part of this Bun workspace, so edits there show up here at once |
| `Dockerfile`, `compose.yaml` | The server in a container, data in the `/data` volume |
| `examples/demo/` | A sample workspace with made-up data (a fictional bakery) |

## How to work

```bash
# fontego-cli must sit next to this repo: core is a link to ../fontego-cli/core
bun install
bun test
bun run typecheck
FONTEGO_DATA_DIR=./data bun server/src/main.ts init you@example.org   # creates the admin and prints their token
FONTEGO_DATA_DIR=./data bun server/src/main.ts serve                  # http://127.0.0.1:8740
docker compose up -d     # or: docker build --build-context fontego-cli=../fontego-cli -t fontego-server .
```

- The tests never touch real data: `startTestServer()` (`server/test/helpers.ts`) runs everything in a temporary
  folder.
- Bun 1.3.14, and git 2.38 or newer.
