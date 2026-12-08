---
title: Removing files from a workspace's history
description: Take a secret, or anything that should never have gone in, out of every commit of a workspace, free its space, and let every synced copy follow by itself.
---

Deleting a file keeps it in the workspace's history: anyone who reads the workspace can still find every version of
it. When something should never have gone in, such as a password, a key or someone's personal data, a server admin
can take it out of the whole history: every commit that had it is written again without it, and its space on the
server is freed. Synced copies follow by themselves, and nobody loses work they hadn't sent.

Only server admins can do it, because it changes every member's history at once, including what they wrote, and the
history is what shows who changed what. It is in the CLI and, for server admins, in the workspace's **Settings** tab,
under **Remove from the history**.

## What it would take

First, without changing anything, see what it would take out:

```sh
fontego admin history remove notes config/secrets.env private --check
```

Each path is a file, or a folder with everything in it, as the workspace has or had it, at any point of its history.
It says how many files and versions go, their size, how many commits change and how many go (a commit that only
touched those files), some of the files, and the paths it found nothing of. Paths with nothing in its history, or that
would take every commit with them, are an error.

## Doing it

```sh
fontego admin history remove notes config/secrets.env private
```

At a terminal it says the same first and asks you to type the workspace's id; with `--yes` it doesn't ask (scripts
and agents must say it). In the web app, **Settings › Remove from the history** shows it and asks for the id too.

While it runs:

- The workspace takes no writes. A write, from the web app, `fontego` or an agent, gets 503 `history_rewriting`
  with a hint to try again in a moment; `fontego sync` leaves with 6 (try again later) and `fontego watch` tries again
  by itself. Reading goes on.
- Before anything changes, the server keeps a copy of the repository as it was, to undo it, for 7 days unless you
  say otherwise (`--keep-days N`, 0 to 30; 0 keeps none). With no room on the disk for that copy, it does nothing.
- Every commit from the first that had those files on gets a new id. A last commit is added, by you, saying what
  was taken out, so the history itself shows it happened. The activity and every page that names a commit follow.
- Then the space is freed: what only those versions held is packed out and deleted, except what the copy keeps.

It answers when it is done, or, for a big workspace, at once (202), and it goes on in the background:
`fontego admin history removals notes` says how it went. Everyone who reads the workspace gets a `history` event in
their [live stream](/guides/live/) when it starts and when it ends.

## Synced copies

Each copy follows at its next sync, without being told: the commits it knew have new ids, and the server answers for
the old ones. What a copy had of those paths stays on that machine, as it was, edited or not, and is never sent
again: `fontego sync` names those files once, and `fontego status` lists them as set aside. Move them out of the
folder if they are still needed there, or delete them. Everything else the copy hadn't sent yet goes up as usual.

If the workspace has one of those paths again later, the copy gets the workspace's file at that path, and the one it
kept goes to a [conflict copy](/guides/sync/#conflict-copies), still never sent.

A `fontego` from before this server could remove anything from a history deletes nothing either, and the server
refuses what was taken out (the same contents, at any path) if it tries to send it again: it is set aside as a
skipped file. One thing to avoid with it: `fontego sync --restore` makes the copy list the whole workspace again,
which deletes the unchanged files of those paths from that copy. Update `fontego` first.

## Undoing it

While its copy is kept, the last removal of a workspace can be undone:

```sh
fontego admin history removals notes   # each removal, how it went, and its copy until when
fontego admin history undo notes 1 --yes
```

The history comes back as it was, every commit with its old id, and what was written since goes on top of it, in
the same order. The writes wait meanwhile, as above. A copy kept for a secret is a copy of the secret: drop it as soon
as you know you won't undo it.

```sh
fontego admin history drop-copy notes 1 --yes
```

## What still has it

Taking something out of the history takes it out of the server's repository. It doesn't reach:

- **Synced copies**, which keep their files (above), and whatever else people made of the workspace: downloads,
  their own Git clones, files in their agents' sessions.
- **Backups** made before it ran, which still hold every version. A backup made after it doesn't. Putting back only
  the database of an earlier backup (`fontego-server restore --database`) is refused once a history changed, since
  its commits no longer match.
- **The copy to undo it**, until its date or until you drop it.

If it was a password or a key, change it as well: it was readable, and may have been copied, before you took it out.
