---
title: Synced folders
description: Keep a local copy of a workspace in sync, resolve conflict copies, and keep files out with ignore rules.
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

## Keep it in sync

```sh
fontego status    # what you changed since the last sync (works offline)
fontego sync      # send your changes up and bring everyone else's down
fontego watch     # keep syncing: seconds after you edit, and as soon as someone else commits
```

`watch` waits while you are offline and carries on when you are back. Only one `fontego` works on a folder at a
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
Refused again as it was, it isn't news: `fontego sync` names it in one line, `Set aside as before: .env (fontego
status says why).`, and in `setAside` with `--json`, and it leaves with 0. Only something new makes a sync leave with
7 (`"complete": false`): a file refused for the first time or for another reason, or changed and refused again,
something that couldn't be read, changes that still wait. So a script or a CI job can tell a new problem from the
`.env` that was always there. To stop a file being sent at all, ignore it (below): an ignored file is no longer set
aside, and neither is one you delete.
A reader's changes wait too: once you are made an editor, the next sync sends them, and a running `fontego watch`
notices within a few minutes (it asks again after 1 minute, then waits longer each time, up to an hour).

A symlink that points outside the folder (to an absolute path, or up past its top) isn't sent either, nor where it
points: `fontego status` and `fontego sync` name it, and it stays in your folder as it is. A file of the workspace
that can't be written in your folder (one of your folders has its name, or your system doesn't take the name) is
named the same way, and comes down by itself once nothing is in its way.

## Folders that can't be read

When `fontego` can't read a folder or a file in your copy (its permissions, a disk error), it leaves it as it was:
nothing in it is sent, nothing in it counts as deleted, and what others change there waits. `fontego status` and
`fontego sync` name it with the reason. Once it can be read again, the next sync catches up by itself.

## Ignore rules

Ignore rules keep files that belong to one machine (dependencies, caches, build output, local `.env` files) from going
up. They use the same syntax as `.gitignore`, with case ignored, in three levels:

| Where | Applies to |
|---|---|
| built in | `.git`, `.fontego`, and system and editor junk |
| `.fontego/ignore` | this copy only; it is never synced |
| `.fontegoignore`, at the top or in any folder | everyone: it syncs with the workspace and travels with templates. A deeper one wins |

Your copy's own rules win: `.fontego/ignore` is applied last, so a `!` in a shared `.fontegoignore` can't send up a
file you keep to yourself.

As in Git, **a rule never deletes anything**: it only keeps new files from going up. A file that is already in the
workspace keeps syncing both ways even if a rule matches it; `fontego status` says so, with the `fontego rm` that
takes it out of the workspace (your copy stays).

```sh
fontego status --ignored        # what the rules keep in this folder
fontego check-ignore build/a.js # which rule matches a path, if any
```

Ignore rules are each copy's convenience. What a workspace protects or rejects is the server's policy, and separate.
