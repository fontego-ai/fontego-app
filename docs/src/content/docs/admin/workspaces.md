---
title: Workspaces
description: Create workspaces from a template or a Git repository, give people roles, say what goes in each folder, give them an icon and tags, choose the categories, and archive or delete them.
---

## Create one

A server admin creates workspaces, and becomes the new workspace's admin:

```sh
fontego workspace create handbook --name "Handbook" --description "How we work"
fontego workspace create handbook --template demo
fontego workspace create handbook --git https://example.org/handbook.git --branch main
```

It starts empty, from a template ([Templates](/admin/templates/): its files, and maybe an icon, tags and a line for
each folder), or from a Git repository with its history (`--no-history` takes only its last version). Through the API, Git repositories must be on the public internet over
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

A workspace always keeps an admin who can sign in, as the server keeps its last server admin: its only one can't be
given another role or taken out (409 `last_admin`, also for a server admin). Make someone else its admin first; to
close the workspace instead, a server admin archives it ([below](#archive-and-delete)). An admin whose account is
disabled doesn't count. Deleting or disabling an account isn't held back by this: a server admin does that, and
server admins manage every workspace, so they can give it a new admin.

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
take one: say what goes in a deeper folder in a `README.md` inside it, which the web app shows under its files. A line
set or taken away shows at once on the tiles of everyone who has the workspace open, and `fontego events` prints it.

The lines live with the workspace, not in its files. Moving or deleting a folder doesn't take its line along: the line
stays under the old name, marked as gone (`(gone)` in the CLI, apart in Settings), until an admin takes it away. If
the folder comes back, so does its line.

## Instructions for agents

Agents that work in a workspace do better when they know its rules: where notes go, how files are named, what not to
touch. A workspace's admins can name up to five files for every agent to read before it works there, in the order to
read them, such as an `AGENTS.md` or a guide written for the team's agents:

```sh
fontego workspace edit notes --instructions "AGENTS.md, guide/for-agents.md"   # the whole list, in order; "" for none
fontego info notes                                                            # shows them
```

- **Every agent learns of them.** They come with the workspace (`fontego info`, and `workspace_info` in the
  [MCP](/guides/mcp/)), and the MCP tells every agent that connects, from claude.ai as from a terminal, to read them
  before working in a workspace and to follow them there, as it would a project's own instructions, unless its person
  asks otherwise. An agent in a synced folder has them as files.
- **Naming a file protects it.** Only the workspace's admins can write a file on the list, whatever its
  [protected paths](/admin/paths/) say: `fontego workspace paths` lists it as `instructions for agents`. A connected
  app or a token never writes one. Read a file before you name it: if an editor wrote it, what it says becomes what
  every agent there is told.
- **Fontego doesn't read them.** It keeps the list, gives it and protects the files; what they say is up to you. A
  file on the list doesn't have to exist yet.

## Icon and tags

Among many workspaces, an icon and a few tags help people find theirs. A workspace's admins set both, in the web app
(Settings › General) or with the CLI:

```sh
fontego workspace icons                                  # the icons there are, and what each suits
fontego workspace edit notes --icon book                 # none takes it away
fontego workspace edit notes --tags "Handbook, Q4 planning"   # the whole list, in order; "" for none
fontego workspace tag notes onboarding                   # one more, at the end
fontego workspace untag notes onboarding
```

**The icon** is one of a closed list of about forty, drawn for Fontego, each named by what it shows (`briefcase`,
`scales`, `lifebuoy`...). It shows on the workspace's card, in the sidebar's pinned ones, in its header and in Jump to.
A name that isn't in the list is refused, and the answer names the icons for what was asked (`--icon legal` suggests
`scales`). Without one, nothing takes its place.

**Tags** are free text, written one way: lowercase words of letters and digits joined by dashes, in any language.
Whatever is typed is kept that way, so "Clients", "clients" and "CLIENTS" are one tag, and "Q4 planning" is
`q4-planning`. A workspace takes up to 10, of up to 32 characters each. They show on its card and in About, and the
home filters by them; with the CLI:

```sh
fontego tags                                # the tags of your workspaces, and how many have each
fontego workspaces --tag clients            # the workspaces with it; --tag clients,legal: with both
```

Both only count the workspaces you see: nobody learns of a tag that only workspaces they aren't in have. The web app
suggests the ones in use when adding one, in Settings and in **New workspace**, which also offers the icon: from a
template, both start as the template's, and only what you change is sent (`--icon` and `--tags` win over the
template's, also to say none).

A server admin can rename a tag, or take it away, in every workspace at once, archived ones too: in the web app,
Admin › Tags, which lists every tag with how many workspaces have it; with the CLI:

```sh
fontego admin tags                                # every tag, and how many workspaces have it (and are archived)
fontego admin tags rename q4-planning "Q1 planning"   # kept as q1-planning, where q4-planning was in each list
fontego admin tags remove old-project             # out of every workspace
```

Renaming to a tag a workspace has already leaves it once, so two tags that mean the same become one. Each answer
names the workspaces that changed; everyone who reads one of them sees it at once.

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
