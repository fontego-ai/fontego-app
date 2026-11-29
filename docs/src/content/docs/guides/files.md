---
title: Working without a copy
description: Read, search, write and edit single files of a workspace from the CLI, for agents and scripts that don't keep a synced folder.
---

An agent or a script doesn't need a synced folder to use a workspace: it can read, write and edit single files.

## Read

```sh
fontego workspaces                    # the workspaces you can see, with your role (--tag clients: with that tag)
fontego info notes                    # what it is for, its tags, and what goes in each top-level folder
fontego ls notes                      # a folder (-r for everything below it)
fontego ls notes --last               # with when each entry last changed, and who changed it
fontego cat notes docs/plan.md        # a file
fontego cat notes logs/day.log --lines 1201-2400   # only those lines of a long one
fontego log notes docs/plan.md        # its history, newest first (--files: what each commit changed)
fontego activity --workspace notes    # what changed lately, by whom
fontego search notes "opening hours"  # text in the workspace's files
fontego search notes AppSumo --files  # only the files that have it, and how many of their lines do
```

`ls` and `cat` take `--rev REV` to look at an earlier version. `cat --lines` takes `120-200`, `120-` to the end, or
`120` alone; with `--json` it says which lines came (`lines`) and how many the file has (`totalLines`), and its hash is
still the whole file's. A listing of the top shows, next to each folder, the
line its admins wrote to say what goes in it. `search` gives each line that has the text (ignoring case), with up to
200 characters each side of it in a long line, and `--path FOLDER` keeps it to one folder. It stops at `--limit`
lines (100 by default, 1000 at most) and says so when there is more. To count rather than read, `--files` gives each
file that has the text with how many of its lines do (`path:3`, as `grep -c` writes it), and how many files and lines
there are in all, past the limit too: with `--json`, in `total`. [History and activity](/guides/activity/) has the
rest.

Through a [token](/guides/tokens/) or a [connected app](/guides/connected-apps/), which never manage a workspace,
`workspaces` and `info` give your role there as what that credential can do, followed by your own when it is more:
`editor (your own: admin)`. With `--json`, that is `role` and `personRole`.

In the web app, a Markdown file shows as a page. Its links to files of the workspace open them, and its images show
when they are files of the same workspace, by a path from the file (`![Sign in](captures/sign-in.png)`) or from its
top (`/guide/captures/sign-in.png`). Nothing else is loaded: an image at a web address becomes a link to it, and one
that points outside the workspace shows its text.

## Write

```sh
fontego write notes docs/new.md < new.md              # create a file
fontego write notes docs/plan.md --base HASH < plan.md # change one
fontego mv notes docs/old.md archive/old.md --base HASH
fontego rm notes docs/old.md --base HASH
```

Every change names the version it starts from with `--base`: the file's `hash`, which `fontego cat ... --json` gives
along with its content. Without `--base`, `write` only creates new files, so it never overwrites one by accident.

## Delete several at once

`rm` takes several files and folders, and deletes them all in one commit. A folder goes with everything in it, and may
be written with its slash at the end. Instead of each one's hash, name the commit you read them at with `--rev`: the
`rev` that `ls`, `cat` and `search` give with `--json`.

```sh
fontego ls notes drafts --json                                   # what is there, and its rev
fontego rm notes drafts/old/ drafts/a.md drafts/b.md --rev REV   # one commit
fontego search notes AppSumo --files --json                      # the files that name it, and the rev searched
```

Each file goes only if it is still as it was in that commit, and a folder only if nothing in it changed and nothing
new came in since. Otherwise nothing is deleted, and the command fails with a conflict (exit code 4) that says what
changed: list it again and decide. One file or folder alone can still go by its `--base HASH` (`ls --json` gives a
folder's hash too). Protected paths and roles hold for each file, as in any write: an editor can't delete a folder
that holds a protected file.

If the file changed meanwhile, the server merges the text when the edits don't touch the same lines. When they clash,
it writes nothing and fails with a conflict (exit code 4); read the file again and redo the change.

The content comes from stdin when it isn't given as an argument, and nothing on stdin is an error, so a forgotten
`< file` never writes an empty file. `--message TEXT` sets the commit message.

Each write is one commit, with the same checks as a sync: roles, secrets, size, and protected and rejected paths.

## Change a piece of a file

To change part of a file without sending all of it, give the exact text that is there and what it becomes:

```sh
fontego edit notes docs/plan.md --old "Opening hours: 9 to 5" --new "Opening hours: 9 to 6"
fontego edit notes docs/plan.md --old "- draft" --new ""           # an empty --new deletes the text
fontego edit notes docs/plan.md --old "2025" --new "2026" --all     # every place it appears
```

The old text must be in the file exactly as you give it (spaces, capitals and line endings too) and only once, so
that it is clear which place changes. If it isn't there, or is there more than once, nothing is written and the
command fails with a conflict (exit code 4) whose hint says what to do: read the file again, or add some of the text
around it, or use `--all`. A file that isn't text (UTF-8), or a symbolic link, can't be edited by pieces: change it
in a synced copy ([Sync](/guides/sync/)).

Several changes to one file go in one commit, from a JSON file or from stdin:

```sh
fontego edit notes docs/plan.md --edits edits.json
fontego edit notes docs/plan.md --edits - < edits.json
```

```json
[
  { "old": "Opening hours: 9 to 5", "new": "Opening hours: 9 to 6" },
  { "old": "2025", "new": "2026", "all": true }
]
```

They apply in order, each to what the one before left, and if one can't, none does. This is also the way to send
texts that are hard to quote in a shell, exactly as they are, the line breaks at their end too. stdin is read only
with `--edits -`, and nothing on it is an error.

Without `--base`, the edits change the latest version. With `--base HASH`, the hash of the version you read
(`fontego cat ... --json`), they change that version, where you chose the text, and are merged with whatever changed
since, as `write --base` does: someone else's change to other lines stays, and one to the same lines is a conflict.
Pass it when you have it. `--json` gives the new hash for the next edit, and `replaced`, how many places each edit
changed.
