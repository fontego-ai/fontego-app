---
title: What is Fontego
description: Shared folders with permissions, history and sync, hosted on your own server and made for people who work with agents.
---

Fontego hosts shared folders, called **workspaces**, on a server you run. Each person keeps a synced copy of the
workspaces they belong to, as an ordinary folder on their machine, and works on it with their usual tools and their
own agent. The server knows who everyone is, what each person may change, and keeps every version.

It is made for teams whose knowledge lives in files: notes, procedures, decisions, prompts and the instructions their
agents follow. Those files are most useful when everyone's agent reads the same, current version, and when nobody can
quietly change what instructs everyone else's agent.

## What you get

- **Workspaces with members.** Each workspace has its own people, as readers, editors or admins. Someone who isn't a
  member doesn't even see that it exists.
- **Sync, not a new editor.** `fontego clone` makes a local copy; `fontego watch` keeps it in sync, seconds after you
  edit and when others change something. Text changed on both sides is merged; a real clash leaves a conflict copy to
  merge by hand.
- **History.** Every change is a commit, with who made it and, when an agent made it, which one.
- **Rules for paths.** By default, agent instructions and skills (`AGENTS.md`, `CLAUDE.md`, `.claude/`...) can only be
  changed by a workspace's admins, and files that would make an agent or an editor run code on its own (hook
  settings, MCP server lists) can't be written at all. Each workspace can have its own lists.
- **A web app** to browse and run workspaces: the files on the left, as a grid, a tree or a view an extension adds
  (such as a map), and on the right each workspace's activity, members, protected and rejected paths and settings.
  You can edit a file there, follow every
  change in your workspaces in Activity, and see in People who you share them with. Server admins invite and manage
  people in People, archive or delete a workspace from its settings, and have Admin for sessions, mail and settings.
  Each form shows the `fontego` command that does the same.
- **One API for everything.** The CLI, the web app and your scripts all use the same HTTP API, and the CLI can do
  anything the web app can.

## What it isn't

- **Not a real-time editor.** Two people don't type in the same document at once; each works on their copy, and sync
  brings the changes together.
- **Not an agent.** Fontego doesn't run models or agents. Each person's agent runs on their own machine, and uses
  Fontego through its synced folder or the CLI.
- **Not a service.** There is no Fontego you sign up for. Each organization runs its own, called an **instance**, with
  its own accounts, mail, settings and name.

## How it is built

The server stores each workspace as a Git repository, so history, merging and integrity come from Git. People never
need Git: the CLI syncs through the API. The server is TypeScript on Bun, with SQLite for accounts and logs, and runs
in one container with its data in one volume.

- `fontego-app`: the server (`fontego-server`) and the web app. AGPL v3.
- `fontego-cli`: the `fontego` command and `@fontego/core`, the contract between the server and every client. Apache
  2.0.

Next: [run one on your machine](/start/quick-start/).
