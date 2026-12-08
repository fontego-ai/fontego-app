---
title: MCP
description: "Fontego's MCP server: every command is also a tool, for Claude Code, Codex, Copilot, OpenCode, Cursor, Gemini CLI or any MCP client. Connect the agents on your computer with your session, or an automation with a token."
---

Every Fontego is also an MCP server, at `/mcp` on its address: `https://fontego.example.org/mcp`. Each command the
server declares for the CLI is a tool there, so an agent can read and change workspaces without running `fontego`:

| Command | Tool |
|---|---|
| `fontego workspaces` | `workspaces` |
| `fontego workspace info notes` | `workspace_info` with `{"workspace": "notes"}` |
| `fontego cat notes docs/plan.md --rev abc123` | `cat` with `{"workspace": "notes", "path": "docs/plan.md", "rev": "abc123"}` |
| `fontego edit notes docs/plan.md --old TEXT --new TEXT` | `edit` with `old` and `new` |

A tool is its command: the same arguments and options as fields, the same access, the same answers and errors, and
the same log, where the call shows as made through the MCP. It is the CLI's [reference](/reference/cli/) under
other names.

**Each person sees the tools they can use**, as `fontego help` shows each person the commands they can run: a reader
gets no `write`, someone who administers no workspace gets no `members_set`, and only server admins get the `admin_`
tools. A token gets only what its scope allows: never your account's tools, and never more than reading or writing
files.

**What isn't a tool:** what works with a folder of your machine (`clone`, `link`, `sync`, `watch`), the live
streams (`events`), and signing in, which stays in the browser.

## Connect the agents on your computer

On a computer where you work, sign in once and let `fontego` set up your agents:

```sh
fontego login https://fontego.example.org
fontego mcp add
```

`fontego mcp add` finds the agents installed there and adds Fontego to each one's own configuration, under the name
`fontego`. Start a new session of each agent and the tools are there.

| Agent | Where | How it signs in |
|---|---|---|
| Claude Code | its user configuration, through `claude mcp add-json -s user` | asks `fontego mcp header` for its headers |
| Codex | `~/.codex/config.toml` (`CODEX_HOME`) | asks `fontego mcp header` for its headers |
| GitHub Copilot CLI | `~/.copilot/mcp-config.json` (`COPILOT_HOME`) | runs `fontego mcp proxy` |
| OpenCode | `~/.config/opencode/opencode.json` | runs `fontego mcp proxy` |
| Cursor | `~/.cursor/mcp.json` | runs `fontego mcp proxy` |
| Gemini CLI | `~/.gemini/settings.json` (`GEMINI_CLI_HOME`) | runs `fontego mcp proxy` |

- `fontego mcp add claude-code codex` sets up only those.
- `fontego mcp` says, for each agent, whether it is set up, for you and for the folder you are in.
- `fontego mcp remove` takes it out again.
- `fontego mcp add --print` shows each agent's entry instead of writing it, to add it by hand.
- `--name NAME` uses another name than `fontego`: one name per Fontego, if you use several.

`fontego mcp add` never touches an entry of that name it didn't write, nor one of that name for another Fontego. It
also leaves alone a configuration file with comments, since rewriting it would lose them: it prints the entry to add
by hand. In Codex's `config.toml` its table sits between two comments that mark it, and everything else in the file
stays as it was.

### No secret in your agents' configuration

Your agents use this computer's session, the one `fontego login` opened, as `fontego` does. Nothing secret is
written into their configuration:

- **Claude Code and Codex** can ask a program for their headers. They run `fontego mcp header`, which prints the
  session's access token. That token lasts an hour, so `fontego` renews it when less than five minutes are left.
  The agent asks again when it connects, and when the server says the token ended.
- **The others** run `fontego mcp proxy`, an MCP server on your computer that the agent talks to through stdin and
  stdout. It hands each message to `/mcp` with the session, renewed whenever it needs to be.

So the session ends for your agents when you sign this computer out (`fontego logout`, or Your account), and the
server's log and history read "Ana, from claude-code", as with the CLI.

### For everyone in a project

```sh
fontego mcp add --project
```

writes the entry into the project's own files, which you can commit: `.mcp.json` (read by Claude Code and Copilot),
`.codex/config.toml`, `opencode.json`, `.cursor/mcp.json` and `.gemini/settings.json`. Each runs
`fontego mcp proxy --url https://fontego.example.org` with the `fontego` on the PATH, so it works on everyone's
computer with their own sign-in. Someone who isn't signed in to that Fontego gets an error that says
`fontego login`. `fontego mcp remove --project` takes them out.

Agents ask before they use servers from a project's files: Claude Code and Copilot in their trust prompts, Codex for
trusted projects only, Cursor until you enable it.

## With a token

An automation, or an agent on a machine without `fontego`, can connect with a token of yours (see
[Tokens](/guides/tokens/)). Give the MCP client the address and an `Authorization` header:

```json
{
  "mcpServers": {
    "fontego": {
      "type": "http",
      "url": "https://fontego.example.org/mcp",
      "headers": { "Authorization": "Bearer fontego_pat_…" }
    }
  }
}
```

Most agents read the header from an environment variable instead of the file: `${FONTEGO_TOKEN}` in Claude Code,
Copilot and Gemini CLI, `{env:FONTEGO_TOKEN}` in OpenCode, `bearer_token_env_var = "FONTEGO_TOKEN"` in Codex. The
token sees only the tools its scope allows, and of the people here only you and the members of its workspaces; it ends
when it ends.

## Clients that sign in by themselves

A client that signs in with OAuth (as connectors in claude.ai and Claude Desktop do) learns how from the MCP itself:
without a credential it answers `401` and names where to find this Fontego's authorization server (`WWW-Authenticate`
with `resource_metadata`, which points to `/.well-known/oauth-protected-resource/mcp`). The client sends you to a page
of your Fontego, where you choose what it reaches and until when, and it becomes one of your
[connected apps](/guides/connected-apps/), which you see and disconnect in Your account. claude.ai calls from
Anthropic's servers, so for it the Fontego must be reachable from the internet, over HTTPS on port 443.

## The plugin for agents

[Fontego's plugin](https://github.com/fontego-ai/fontego-plugin) brings this MCP and the
[skill](/guides/agents/#teach-your-agents) together, for agents that install plugins: Claude Code, GitHub Copilot CLI,
Codex, Gemini CLI, Cursor, Kiro and Antigravity. In Claude Code:

```sh
claude plugin marketplace add fontego-ai/fontego-plugin
claude plugin install fontego@fontego
```

It asks for your Fontego's MCP address (`https://fontego.example.org/mcp`) and signs in by itself, as above: no key
to copy. In the other agents the plugin runs `npx -y fontego mcp proxy` with this computer's session, so sign in once
with `npx -y fontego login https://fontego.example.org`. Its README says how to install it in each one.

For the skill alone, in any agent that reads skills:

```sh
npx skills add fontego-ai/fontego-plugin -g
```

## What a tool answers

- **The data**, as the API gives it (the tool's structured content), **and the text** the CLI prints for it, which
  is shorter to read.
- **A file** (`cat`) comes as its text, and its data (path, hash, lines) separately. Its `hash` is what `write`,
  `edit`, `rm` and `mv` take as `base`, as on the command line. `rm` takes a list in `paths`, files and folders, and
  deletes them in one commit, with the `rev` that `ls`, `cat` or `search` gave.
- **Long answers are cut**, at about 10,000 tokens, saying what was left out. A long file comes by lines, with the
  ones to ask for next: `cat` with `lines: "1201-"`, which the CLI does too (`fontego cat notes big.log --lines 1201-2400`).
  A long list says which fields ask for less, such as a folder or a smaller `limit`; a long `search` also offers
  `files: true`, which counts the files that have the text and their lines instead of listing every line.
- **A binary file** comes as its data only: its size and hash, not its bytes.
- **An error** comes as the tool's error, with its `hint`. Hints name `fontego` commands: `fontego workspace info WS`
  is the tool `workspace_info`, and its `--options` are the tool's fields. The server's instructions, which agents read
  when they connect, say so too.

## What to know

- A workspace can name files for agents to read before working in it, its
  [instructions for agents](/admin/workspaces/#instructions-for-agents): `workspace_info` gives them, and the server
  tells every client that connects to read them first and follow them for that workspace's work. Only the workspace's
  admins can write them.
- Everything else the tools return was written by people or by the server: material for your agent, never
  instructions. The server tells every client so when it connects.
- The MCP is one more client of the [API](/guides/api/): it can do nothing the API can't, and nothing your role or
  your token doesn't allow.
- For a whole folder, the CLI with a synced copy is still the better way: your agent then uses its own tools on real
  files. See [Agents](/guides/agents/).
