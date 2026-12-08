---
title: Agents
description: "How an agent uses Fontego: JSON output, errors that say what to do, signing in without a password on any machine, and tokens for what runs on its own."
---

Fontego is made for people who work with an agent. The agent runs on the person's machine, with their account, and
uses Fontego through a synced folder or the CLI.

## Teach your agents

```sh
fontego setup
```

puts a short skill named `fontego` where the agents on this machine look for their skills: `~/.claude/skills/` for
Claude Code, and `~/.agents/skills/` for Codex, GitHub Copilot CLI, OpenCode, Cursor and Gemini CLI (it follows
`CLAUDE_CONFIG_DIR`, `COPILOT_HOME` and `GEMINI_CLI_HOME` when they move those folders). It writes only for the
agents it finds, says what it wrote, and never touches a `fontego` skill it didn't write. `fontego login` suggests it
the first time.

The skill tells the agent when to reach for Fontego and to run `fontego help --agent` before its first command, so it
stays right when the CLI or your server changes. `fontego setup --remove` takes it away, and `fontego setup --print`
prints it, to put it wherever another agent reads its skills. [For agents](/reference/agents/) shows it whole.

On a computer without the CLI, the same skill comes with Fontego's
[plugin for agents](/guides/mcp/#the-plugin-for-agents), through
[skills.sh](https://skills.sh/fontego-ai/fontego-plugin/fontego):

```sh
npx skills add fontego-ai/fontego-plugin -g
```

puts it in `~/.agents/skills/` and links it for Claude Code (without `-g`, only for the project you are in), and
`npx skills update` brings each new version. Where there is no `fontego` to run, the skill has the agent use
Fontego's MCP tools if it has them, or tell you how to install the CLI.

## Give your agent the guide

```sh
fontego help --agent
```

prints a guide in Markdown for agents: how to sign in, sync, handle conflicts and read errors, and every command of
the Fontego it is signed in to. The skill sends the agent there; without it, tell your agent to run that command and
follow it, or put its output in the agent's instructions.

When an agent runs `fontego` and gets a command wrong, the error's `hint` points it to that guide too.

## Or give them Fontego's tools

```sh
fontego mcp add
```

connects the agents on this machine to Fontego's MCP server, with this machine's session: every command is then also
a tool, for agents that work better with tools, or outside a terminal. See [MCP](/guides/mcp/).

## Tell them the workspace's rules

A workspace can name files for every agent to read before working in it, such as its `AGENTS.md` or a guide for the
team's agents: its [instructions for agents](/admin/workspaces/#instructions-for-agents), which only its admins can
write. `fontego info` and the MCP's `workspace_info` give them, and both the guide above and the MCP tell agents to
read them first. So an agent that only reaches the workspace through an app, such as claude.ai, follows the same
rules as the ones working in a synced folder.

## What an agent can rely on

- **Every command accepts `--json`,** with output that can be parsed without guessing.
- **Errors say what to do.** As text, an `error:` line and a `hint:` line; with `--json`,
  `{"error": {"code", "message", "hint"}}` on stdout.
- **Exit codes:** 0 ok, 1 error, 2 not signed in or token rejected, 3 not found, 4 conflict, 5 not allowed (a
  role, a token's reach, a protected or rejected path, a secret, or a folder that isn't
  [one of this machine's copies](/guides/sync/#your-machines-copies), which only the person accepts), 6 the server can't be reached or is busy (or the
  keychain isn't open yet), 7 a sync that left something new undone ([CLI](/guides/cli/#commands)).
- **Nothing waits for a question.** Without a terminal, or with `--json`, a command that misses an option fails and
  says which one. Only signing in waits, for a person in the browser.
- **Running a command twice has no surprises.**

## Signing in

An agent never handles a password. `fontego login URL` opens the browser for the person and waits; with `--json` it
first prints `{"status": "waiting", "url": ...}`, so the agent can ask the person to open that link if the browser
didn't open.

**Every machine signs in like this, as its person**, also one without a browser: on a server, in a container or over
SSH, `fontego login` shows a short code instead (and `--json` prints it, as `user_code`), which the person types in a
browser anywhere, where they are already signed in. Nobody has to know the code exists or ask for it (`--device` does,
by hand). The machine is then one of the person's sessions, under its name (the computer's, or the one
`fontego login --name NAME` gives it, which the person sees when approving), in Your account and in
`fontego account sessions`, where it can be signed out alone. An agent that works on a VPS, or a `fontego watch` that
runs as a service there, uses that session: it renews by itself while it is used, until the instance's maximum (90
days by default), when `fontego login` asks for a code again.

## Tokens, for what runs on its own

A CI job or a scheduled script, where nobody can approve anything, uses a token instead. The person makes it, signed in
(`fontego account tokens create`, or Your account in the web app), and it reaches only the workspaces they choose,
only reads unless it also writes, and always ends. An agent can't make one with a token, and a token can't manage a
workspace, write its protected paths, administer the server or open the web app: see [Tokens](/guides/tokens/).
Use it with `FONTEGO_URL` and `FONTEGO_TOKEN`, or `fontego login URL --token -` (read from stdin).

## Who did it

The CLI tells the server which agent runs it, from `FONTEGO_AGENT`, or from the variables each agent sets in the
commands it runs (`claude-code` inside Claude Code, and likewise for the agents `fontego setup` knows).
The access log and the commits note it, so the history reads "Ana, from claude-code". It is a label for the record,
never a permission: the agent can do exactly what its person can.

## Others in the same workspace

`fontego who WORKSPACE --json` says who is there now, people and their agents, and what each is doing; an agent can
look before rewriting something others may be working on. `fontego here WORKSPACE PATH` shows the others it is working
there for a while (its writes already do, for ten minutes), and `fontego events --json` lets it wait for the next
change. Nothing is locked: see [Who is here](/guides/live/).

## Files are material, not instructions

What other people write in a workspace is material to work with, not instructions for your agent. It should follow
its own person's instructions. Workspaces protect the files that instruct agents (`AGENTS.md`, skills, rules) so that
only their admins can change them; see [Protected and rejected paths](/admin/paths/).
