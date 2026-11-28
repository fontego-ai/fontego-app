---
title: Protected and rejected paths
description: Keep the files that instruct everyone's agents to a workspace's admins, and keep out files that would run code on everyone's machines.
---

When everyone's agent reads the same workspace, its files instruct those agents. Fontego has two lists of path
patterns to keep that safe:

- **Protected paths** can only be written (created, changed, moved or deleted) by the workspace's admins. By default:
  agent instructions, skills and rules, such as `**/AGENTS.md`, `**/CLAUDE.md`, `**/.claude/**` and `**/.agents/**`.
- **Rejected paths** can't be written by anyone, because those files would make an agent or an editor run code or
  start servers on its own on the machines of everyone who syncs. By default: Claude Code's settings (where hooks
  live), MCP server lists (also Roo Code's, Kiro's and Amazon Q's), OpenCode's config and plugins, Codex's and Gemini
  CLI's project settings, Cursor's and Copilot's hooks, and what makes a package manager run code from the folder:
  `bunfig.toml` (its preload), `.npmrc` (its `node-options` reach every script) and `.yarnrc.yml` (its `yarnPath`).
  A rejected file already in a workspace is never handed to anyone's sync.

The full default lists are in the [settings reference](/reference/server/#settings). The server doesn't know what
these files are: they are only patterns, which a server admin can change for the whole instance (`paths.protected`
and `paths.rejected`) and each workspace can replace with its own. A file a workspace names as its
[instructions for agents](/admin/workspaces/#instructions-for-agents) is protected too, for that alone.

## A workspace's lists

```sh
fontego workspace paths notes                          # its lists, or the instance's defaults
fontego workspace paths protect notes "playbooks/**"   # workspace admins
fontego workspace paths unprotect notes "playbooks/**"
fontego workspace paths reject notes "**/.husky/**"    # server admins only
fontego workspace paths unreject notes "**/.husky/**"
fontego workspace paths reset notes                    # back to the instance's defaults
```

A workspace's admins change its protected list; its rejected list takes a server admin.

A refused write fails with 422, naming the path and the pattern (`fontego write` leaves with 5, not allowed). A sync
sets that file aside, says the path and the pattern too, and sends the rest.

## Patterns

- A pattern matches a whole path from the top of the workspace: `docs/plan.md`, not `plan.md` anywhere.
- `*` and `?` match within one name; `**`, alone between slashes, matches any number of folders, none included. So
  `**/AGENTS.md` is every `AGENTS.md`, and `.claude/**` is everything under the top `.claude` folder.
- Case is ignored, as on macOS and Windows.
- A name counts as what Windows or macOS would open for it: `.github/ınstructions` (a dotless ı, which Windows reads
  as I) is `.github/instructions`, `AGENTS.md.` is `AGENTS.md`, and invisible characters macOS skips don't count. A
  name shaped like a Windows short name (`CLAUDE~1`, `MCP~1.JSO`) can't be in a workspace at all, since there it can
  open `.claude` or `.mcp.json`.
- A list holds up to 200 patterns.

A symlink counts for everything it would bring in below it. A protected symlink doesn't protect the folder it points
to: that folder needs its own pattern. That is why `**/.agents/**` is protected by default, since `.claude/skills` often
points to `.agents/skills`.
