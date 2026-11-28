---
title: Workspaces
description: Create workspaces from a template or a Git repository, give people roles, say what goes in each folder, choose the categories, and archive or delete them.
---

## Create one

A server admin creates workspaces, and becomes the new workspace's admin:

```sh
fontego workspace create handbook --name "Handbook" --description "How we work"
fontego workspace create handbook --template demo
fontego workspace create handbook --git https://example.org/handbook.git --branch main
```

It starts empty, from a template (`fontego workspace templates` lists them), or from a Git repository with its history
(`--no-history` takes only its last version). Through the API, Git repositories must be on the public internet over
https; on the server's machine, `fontego-server workspace create` also takes a folder, a `.zip` or a local repository
([Install](/self-hosting/install/#the-first-run)).

Files that the workspace's rules refuse, or that the source's `.fontegoignore` files leave out, aren't brought in, and
the answer lists them.

Nobody sees a new workspace until it is full. Two creations of the same id at once: one makes it and the other gets
409. If a creation is cut short (the server stopped while it imported), the id stays taken by that unfinished
creation, which nobody sees: run the same command again to start it afresh, or remove what it left with
`fontego admin workspaces delete ID --confirm ID`. `fontego-server doctor` lists unfinished creations.

## Members

```sh
fontego members notes                              # who is in it, with their role
fontego members set notes ana@example.org editor   # reader, editor or admin
fontego members remove notes ana@example.org
```

The person needs an account first ([People and accounts](/admin/people/)). A workspace's admins manage its members, its details (`fontego workspace edit`) and its
[protected paths](/admin/paths/).

## What goes in each folder

A workspace's admins write one line for each top-level folder, to say what goes in it. It shows on the folder's tile in
the web app, next to the folder in `fontego ls`, and with the workspace in `fontego info`, so people and their agents
know where things go:

```sh
fontego workspace folders notes                                   # its top-level folders, and their lines
fontego workspace folders set notes clients "One folder per client: context, meetings and proposals."
fontego workspace folders unset notes clients                     # the line goes; the folder stays
```

In the web app it's Settings › Top folders. A line is one line of up to 300 characters, and only top-level folders
take one: say what goes in a deeper folder in a `README.md` inside it, which the web app shows under its files.

The lines live with the workspace, not in its files. Moving or deleting a folder doesn't take its line along: the line
stays under the old name, marked as gone (`(gone)` in the CLI, apart in Settings), until an admin takes it away. If
the folder comes back, so does its line.

## Categories

The home of the web app groups workspaces by category. By default a category is any text. A server admin can fix
the list instead, in the order the web app shows them:

```sh
fontego admin settings set workspaces.categories "Clients,Internal,Projects"
fontego categories                                   # the list, or the ones in use, and how many of yours have each
fontego workspace edit notes --category internal     # stored as the list spells it: Internal
```

With a list, a workspace's category is one of it or none, and anything else is refused with the list. Creating or
editing a workspace in the web app offers a drop-down of it. A workspace that already had a category outside the list
keeps it until someone changes its category. An empty list (`fontego admin settings reset workspaces.categories`)
lets any text through again.

## Archive and delete

```sh
fontego admin workspaces                    # every workspace of the instance
fontego admin workspaces archive notes
fontego admin workspaces unarchive notes
fontego admin workspaces delete notes --confirm notes
```

An archived workspace leaves everyone's list and takes no writes: its files, description, folder lines and members
stay as they were, and synced folders keep their own changes until it is brought back. Only an archived workspace can be deleted
(or an unfinished creation), for good, with its files and history, and the command asks for its name again.
