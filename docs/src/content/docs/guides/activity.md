---
title: History and activity
description: Who changed what, across every workspace you can read or in one of them, with the files of each change and when each file last changed.
---

Every change to a workspace is a commit, and Fontego keeps who made it: the person, and the agent when one did it.

## Everything that changed

```sh
fontego activity                                  # every workspace you can read, newest first
fontego activity --files                          # with the files each change touched
fontego activity --workspace notes                # one workspace (an archived one too)
fontego activity --person ana@example.org         # one person, by email or by account id
fontego activity --agents                         # only what agents did (--people: only what people did)
fontego activity --archived                       # archived workspaces too
```

It gives 30 changes at a time (`--limit N`, at most 200). The last line says how to go on: run the same command with
`--cursor` and the value it prints. New changes that come in meanwhile never move a page you already read. Changes go
by the date their author gave them, so a history imported meanwhile, with older dates, lands among pages already
read: start again from the newest to see it.

In the web app, the same list is **Activity** in the sidebar, each workspace's **Activity** tab and the recent changes
on a person's page.

## Who made a change

A change written through Fontego (a sync, the web, `fontego write`, the API) belongs to the account that wrote it, and
shows its name of today: an email that changes later doesn't lose anyone their history. It also says from which agent,
and from which client, session or token.

A history imported from Git keeps its own authors. Each of those commits belongs to the account that has its author's
email today, if one does; otherwise it shows the author as Git has it. A name or an id written in an imported commit
never makes it anyone else's.

## The files of a change

```sh
fontego log notes --files             # a workspace's history, each commit with its files
fontego log notes docs/plan.md --files # the history of one file or folder
```

`fontego log` gives 20 commits at a time (`--limit N`, at most 500). When there are older ones, the last line says how
to go on, as with `activity`: the same command with `--cursor` and the value it prints. A cursor keeps its place in
that history: commits made meanwhile go to the newest page, never to the next one, and a cursor of one file's history
doesn't serve another's. In the web app, a file's history (**History** on a file, its Activity tab with only that
file) shows 30 at a time, and **Show older changes** brings the next ones.

Each change lists what it added (`A`), changed (`M`) or deleted (`D`), the first 100 and how many there are in all; the
web app marks them `+`, `•` and `−`, with the word on hover. A move is a deletion and an addition, as in a sync. A
merge, in a history imported from Git, lists what it brought to the line it merged into.

A file the workspace rejects today is marked: sync leaves its changes out of everyone's copies
([Protected and rejected paths](/admin/paths/)). The web app says **Rejected path** next to such a change.

## When each file last changed

```sh
fontego ls notes --last          # each entry, with its last change, who made it and its message
fontego ls notes docs --last     # inside a folder
fontego ls notes -r --last       # every file
```

A folder's last change is the newest one to anything below it. Changes count along the line the workspace moved
along: in an imported history with branches, a merge counts for what it brought, so a file changed on a branch shows
the merge, while `fontego log` on that file also lists the commit on the branch.

On a very long history one call reads up to 50,000 commits; entries it didn't reach show no last change, the command
says so, and asking again reads on. The web app shows the same next to each tile in the grid and in a folder's list.

## Who sees what

Activity only ever shows changes of workspaces you can read now, and a server admin's of all of them. Asking for a
workspace you aren't in answers as if it didn't exist, as everywhere else.

`--person` takes anyone you see in People, and anyone whose changes are among the ones you read, even after they left
the workspace or their account was disabled. A token sees fewer people than you
([who sees whom](/admin/people/#who-sees-whom)), but follows the same way whoever made a change in its workspaces.

Right after an upgrade, the server reads every workspace's history once to answer activity quickly. Until it has,
the answer says which workspaces may be missing (`indexing` in `--json`).
