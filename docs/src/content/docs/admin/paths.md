---
title: Protected, rejected and union paths
description: Keep the files that instruct everyone's agents to a workspace's admins, keep out files that would run code on everyone's machines, and keep both additions in notes everyone adds to.
---

When everyone's agent reads the same workspace, its files instruct those agents. Fontego has two lists of path
patterns to keep that safe, and a third for files that everyone adds to:

- **Protected paths** can only be written (created, changed, moved or deleted) by the workspace's admins. By default:
  agent instructions, skills and rules, such as `**/AGENTS.md`, `**/CLAUDE.md`, `**/.claude/**` and `**/.agents/**`.
- **Rejected paths** can't be written by anyone, because those files would make an agent or an editor run code or
  start servers on its own on the machines of everyone who syncs. By default: Claude Code's settings (where hooks
  live), MCP server lists (also Roo Code's, Kiro's and Amazon Q's), OpenCode's config and plugins, Codex's and Gemini
  CLI's project settings, Cursor's and Copilot's hooks, and what makes a package manager run code from the folder:
  `bunfig.toml` (its preload), `.npmrc` (its `node-options` reach every script) and `.yarnrc.yml` (its `yarnPath`).
  A rejected file already in a workspace is never handed to anyone's sync. A workspace may also reject anything else
  it keeps out, such as the code folders of a project that lives next to its notes. The default list is also the
  floor of `fontego` itself: [whatever a server's rules say](/guides/sync/#files-that-run-code), it never writes one
  of those files on the machine that syncs, nor sends one up, so emptying the list on a server doesn't put them on
  anyone's machine.
- **Union paths** are where two people adding lines at the same place of a file at once both keep theirs, instead of
  a [conflict copy](/guides/sync/#conflict-copies) (below). Empty unless the workspace's admins list some.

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
fontego workspace paths union notes "journal/**"      # workspace admins
fontego workspace paths ununion notes "journal/**"
fontego workspace paths reset notes                    # protected and rejected, back to the instance's defaults
fontego workspace paths reset notes --kind union       # empties the union list
```

A workspace's admins change its protected and union lists; its rejected list takes a server admin. In the web app,
they are in the workspace's **Security** tab.

A refused write fails with 422, naming the path and the pattern (`fontego write` leaves with 5, not allowed). A sync
sets that file aside, says the path and the pattern too, and sends the rest. Someone who isn't an admin of the
workspace is told to ask one. Through a [token](/guides/tokens/) or a [connected app](/guides/connected-apps/), which
never write a protected path, an admin is told to make that change signed in as themselves.

## Both additions kept

In a union path, when two people change a file from the same version and both only add lines, at the same place, the
file keeps both additions: the one already in the workspace first, then the other. Nobody gets a conflict copy. It is
Git's `merge=union`, held to the case where nothing can be lost: if either took out or changed a line, the file gets a
conflict copy, as anywhere else. Additions at different places merge everywhere, union path or not.

It suits notes and logs where people add entries at the end, such as a dated journal. Two entries added at once both
stay, one after the other.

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
