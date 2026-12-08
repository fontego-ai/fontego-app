---
title: Synced folders
description: Keep a local copy of a workspace in sync, resolve conflict copies, and keep files out, both ways, with ignore rules.
---

A synced folder is an ordinary folder on your machine that holds a workspace. You and your agent edit it with any
tool; `fontego` keeps it in step with the server.

## Get a copy

```sh
fontego clone notes            # into ./notes
fontego clone notes ~/notes    # or anywhere
```

To bring a folder that already has files into a workspace, run `fontego link notes` inside it: it connects the folder
and sends its files up. A big folder goes up in several change sets; if the link stops halfway (a lost connection,
Ctrl+C), what was sent stays sent, and `fontego sync` in that folder sends the rest.

The folder gets a hidden `.fontego/` with its own state: leave it alone.

## Your machine's copies

A `.fontego/` says which server and workspace its folder syncs with, so one copied along with a folder (in a zip, a
Git repository, a shared drive, or from someone else's copy) would send what that folder holds to their workspace, as
you, the first time anything ran `fontego sync` there. So each machine keeps its own list of its copies: the ones its
`clone` and `link` made, and the ones you accepted. `sync` and `watch` run only in those.

```sh
fontego copies                   # this machine's copies: folder, workspace, server, since when
fontego copies accept ~/notes    # this folder is my copy: sync and watch run there from now on
fontego copies forget ~/notes    # take it off the list (nothing in it, nor in the workspace, changes)
```

In a folder that isn't on the list, `fontego sync` asks you first, when you are at a terminal; anywhere else (a
script, an agent, `--json`) it doesn't sync and leaves with code 5 (`copy_not_accepted`), naming the `fontego copies
accept` that would. An agent is told to ask you, never to accept a folder on its own. `fontego watch` there waits,
says so once, and starts by itself once you accept the folder: a `watch` that runs as a service keeps running.
`fontego status` still works there and says that the folder isn't accepted yet.

Each copy also carries a random id in its state, so a `.fontego/` put in place of one of your copies, or a copy moved
or copied to another folder, is told apart from it and asked about again. Copies made by a `fontego` from before this
list need accepting once, with `fontego copies accept DIR`: it only reads the folder, so it is safe while an older
`watch` runs there, and the next sync gives the copy its id.

## Keep it in sync

```sh
fontego status    # what you changed since the last sync (works offline)
fontego sync      # send your changes up and bring everyone else's down
fontego watch     # keep syncing: seconds after you edit, and as soon as someone else commits
```

`watch` waits while you are offline and carries on when you are back. It waits the same way for the system keychain
that holds your sign-in, when it isn't open yet: a `watch` that starts with the computer, before you sign in to the
desktop, says `waiting for the keychain` once, and syncs as soon as it opens (any other `fontego` command then leaves
with exit code 6, try again later, and says to unlock it). Only one `fontego` works on a folder at a
time: a `fontego sync` while a `watch` runs there is refused (the watch keeps it in sync anyway), and of two `link`s
or `clone`s into one folder, the second finds it taken. A lock left by a process that crashed is taken over by the
next one.

`watch` listens only to what can sync. A folder the [ignore rules](#ignore-rules) leave out, such as `node_modules` or
a code repository inside the workspace's folder, costs it nothing: on Linux, where every folder watched takes one of
the watches each person's programs share (`fs.inotify.max_user_watches`), it watches only the folders it syncs.

Each sync sends whole files together with the version each one started from, so nothing is overwritten by accident.
If someone changed the same file meanwhile, the server merges the text when the edits don't touch the same lines.
In the paths a workspace lists as [union](/admin/paths/#both-additions-kept), such as its notes, two people adding
lines at the same place both keep theirs, one after the other, as long as neither took out or changed a line.

## Conflict copies

When two edits change the same lines (or add lines at the same place, outside a
[union path](/admin/paths/#both-additions-kept)), the file keeps the server's version and yours is saved next to it,
with your name (as your account had it when you cloned, or the part of your email before the `@` if it has none) and
the time:

```text
plan.md
plan (conflict Ana Ruiz 2026-11-19 10.42.07).md
```

The copy syncs to everyone in the workspace, so the name says whose version it is; if two people share a name, the
time and `fontego log` say which one it was.

`fontego conflicts` lists the copies waiting. Merge each one into its file by hand (or ask your agent to), delete the
copy and sync.

## Skipped files

Some files are refused by the server, and `fontego sync` reports them as skipped, with why and what to do, while the
rest go through:

- you are a reader of the workspace;
- the file looks like a secret (`.env`, private keys) or is over the size limit;
- it is a [protected path](/admin/paths/) and you aren't an admin of the workspace;
- it is a [rejected path](/admin/paths/), which nobody can write.

The file stays in your folder as it is. Files on a rejected path are never sent down to anyone either.

```
skipped templates/contract.md: Only an admin of "contracts" can write templates/contract.md: it is a protected path. It matches "templates/**" (fontego workspace paths contracts). Ask an admin of the workspace to make this change.
To keep a file here without sending it, list it in .fontegoignore (every copy) or .fontego/ignore (only this one).
```

Nothing needs touching for a skipped file to go up later. It goes again as soon as you change it, and, the same
content, after a while (5 minutes, then twice as long after each refusal, up to 6 hours), in case the rules changed.
A protected path refused to someone goes again as soon as someone else sends it: after a `fontego link` with a token
(which never writes a protected path), the first `fontego sync` signed in as yourself, an admin, sends it at once; and
once you are made an admin, a running `fontego watch` notices within minutes.
Refused again as it was, it isn't news: `fontego sync` names it in one line, `Set aside as before: .env (fontego
status says why).`, and in `setAside` with `--json`, and it leaves with 0. Only something new makes a sync leave with
7 (`"complete": false`): a file refused for the first time or for another reason, or changed and refused again,
something that couldn't be read, changes that still wait, [deletions held back](#when-many-files-disappear-at-once). So a script or a CI job can tell a new problem from the
`.env` that was always there. To stop a file being sent at all, ignore it (below): an ignored file is no longer set
aside, and neither is one you delete.
A reader's changes wait too: once you are made an editor, the next sync sends them, and a running `fontego watch`
notices within a few minutes (it asks again after 1 minute, then waits longer each time, up to an hour).

A symlink that points outside the folder (to an absolute path, or up past its top) isn't sent either, nor where it
points: `fontego status` and `fontego sync` name it, and it stays in your folder as it is. A file of the workspace
that can't be written in your folder (one of your folders has its name, or your system doesn't take the name) is
named the same way, and comes down by itself once nothing is in its way.

## Files that run code

Some files make an agent, an editor or a package tool run code by themselves in the folder they are in: Claude Code's
settings with their hooks (`.claude/settings.json`), the MCP server lists of a project (`.mcp.json`,
`.vscode/mcp.json`, ...), OpenCode's plugins, and the settings of Bun, npm and Yarn that run a program with any
command there (`bunfig.toml`, `.npmrc`, `.yarnrc.yml`). They are the server's default
[rejected paths](/admin/paths/), and `fontego` itself never syncs them either, whatever a server's rules say:

- **The workspace's** (a server whose admins emptied the list, or one you don't trust) never come down: `fontego sync`
  names each one the first time, `fontego status` keeps naming it, and it stays in the workspace, where
  `fontego cat` reads it.
- **Yours** never go up: `fontego status` lists them as `not synced`, and `fontego sync` names them in one line
  (`codeFiles` with `--json`). Neither makes a sync fail.

Nothing is deleted on either side: a copy that synced one with an older `fontego` keeps its file as it is, and so does
the workspace. `fontego check-ignore PATH` says when a path is one of them. The list is in `fontego`'s code, the same
one the server starts with, so it grows with each version.

## Folders that can't be read

When `fontego` can't read a folder or a file in your copy (its permissions, a disk error), it leaves it as it was:
nothing in it is sent, nothing in it counts as deleted, and what others change there waits. `fontego status` and
`fontego sync` name it with the reason. Once it can be read again, the next sync catches up by itself.

## When many files disappear at once

A copy can lose its files without anyone meaning to delete them: a folder emptied by mistake (`rm -rf notes/*`), a
disk that isn't there, a tool or an agent that cleans up (`git clean`). So `fontego` doesn't take that for deletions:

- **The folder, or its `.fontego/`, is removed** while `fontego` works on it: it stops without deleting anything in
  the workspace, and doesn't make the folder again. `fontego watch` stops for good and says so (`copy_gone`), with the
  `fontego clone` that makes a copy again.
- **Half of the copy or more, and at least 5 files, deleted at once:** the sync holds those deletions back, sends the
  rest, and the workspace keeps those files until you choose. `fontego sync` names them and leaves with 7 (`held`
  with `--json`), `fontego status` names them too, and `fontego watch` says it once:

  ```text
  held back: 11 files deleted here at once (AGENTS.md, README.md, notes/a.md and 8 more), half of this copy or more, so the workspace keeps them until you choose:
    to delete them there too: fontego sync --allow-deletes /home/ana/notes
    to bring them back here:  fontego sync --restore /home/ana/notes
  ```

  Moving files to another folder isn't losing them: a file whose content is still in the copy under another name
  doesn't count. A `watch` running in the folder has to stop first, since only one `fontego` works on a folder at a
  time. To delete many files on purpose without stopping it, `fontego rm WORKSPACE PATH...` deletes them in the
  workspace in one commit, and the watch takes that in.

## Ignore rules

Ignore rules keep files that belong to one machine (dependencies, caches, build output, local `.env` files) out of
sync, both ways: what they ignore doesn't go up, and what they ignore in the workspace doesn't come down to a copy
that doesn't have it. They use the same syntax as `.gitignore`, with case ignored, in three levels:

| Where | Applies to |
|---|---|
| built in | `.git`, `.fontego`, and system and editor junk |
| `.fontego/ignore` | this copy only; it is never synced |
| `.fontegoignore`, at the top or in any folder | everyone: it syncs with the workspace and travels with templates. A deeper one wins |

Your copy's own rules win: `.fontego/ignore` is applied last, so a `!` in a shared `.fontegoignore` can't send up a
file you keep to yourself.

**A rule never deletes anything**: it only leaves out files your copy doesn't have. A file your copy already has
keeps syncing both ways even if a rule matches it; `fontego status` says so, with the `fontego rm` that takes it out
of the workspace (your copy stays).

A file of the workspace that your rules ignore, and that your copy doesn't have, stays on the server. Unlike Git, this
keeps a copy that lives in a folder of code safe: a file someone else writes in `webapp/` never lands in your
repository if your copy ignores `webapp/`. `fontego sync` (and `watch`) names it the first time, with the rule, and
`fontego status` keeps naming it; neither counts as a failure:

```text
left on the server webapp/notes.md: ignored here by .fontego/ignore:3 (webapp/), through the folder webapp/
```

If your copy has a file of its own at that path, which the rules ignore too, both stay as they are, and the line says
so. Once the rules no longer ignore the file (you change `.fontego/ignore`, or someone a `.fontegoignore`), the next
sync brings it down; if a file of yours is there by then, they meet as two new files of one name do: the workspace's
in place, yours as a conflict copy.

A new copy (`fontego clone`) takes the workspace's `.fontegoignore` files first, so what they ignore doesn't come down
to it either, even if older copies have it.

```sh
fontego status --ignored        # what the rules keep in this folder, and each file they leave on the server
fontego check-ignore build/a.js # which rule matches a path, if any, and whether the workspace has it
```

Ignore rules are each copy's convenience. What a workspace protects or rejects is the server's policy, and separate.
