---
title: Who is here
description: "See who is in a workspace now, people and their agents, show where you work, and follow what happens as it happens: in the web app, the CLI and the API."
---

Fontego doesn't lock files: two people, or two agents, can change the same file and the server merges what doesn't
clash. What it does is tell everyone who is around and what they are doing, so nobody rewrites a folder someone else
is working in without knowing. It is a notice, never a lock.

## In the web app

- **Changes come in by themselves.** When someone else changes a workspace, the page you are on brings itself up to
  date: the cards on the home page, the folder or file you have open, the lines of its top folders, its history and
  Activity. New changes go on top,
  marked **New**, and nothing moves under you: the scroll, the filters and what you are typing stay as they are.
- **So do your pins and other people's accounts.** A workspace you pin or unpin elsewhere (another browser, `fontego
  pin`) comes and goes in the sidebar. An account added, renamed, disabled or removed shows on People and on that
  person's page as soon as it changes, unless you are typing in that page's forms. Grid or tree, chosen elsewhere,
  applies from the next page you open.
- **The file you are editing is never touched.** If someone changes it while you edit, the notice at the top says so;
  when you save, Fontego puts your text together with theirs, or tells you where you both changed the same lines and
  saves nothing.
- **Who is here** shows in five places: a green dot beside a pinned workspace in the sidebar, a line on its card ("Ana
  is working here", "3 here now"), "Here now" in the workspace's header, the **Here now** block of its About tab with
  what each person or agent is doing, and **Working now** at the top of Activity. You don't see your own tabs there,
  but you do see your agents.

One browser keeps one connection open, however many tabs it has: the tabs share it. A tab you aren't looking at
stops drawing and, after two minutes, lets go of the connection and stops showing you as present; when you come back
to it, it catches up.

## What counts as being here

| Who | Shows as | For how long |
|---|---|---|
| A tab of the web app open in a workspace | reading in the web, or editing a file in the web | while the tab is open and seen (two minutes after it is closed or hidden, at most) |
| Someone, or their agent, who writes to it | working in what they touched: the file, or the folder the files share | ten minutes after their last write |
| Someone who says so with `fontego here` | working, or editing or reading with `--doing`, in a file or folder | the minutes they give (15 by default) |

A synced folder kept by `fontego watch` doesn't count by being open: nobody may be at that computer. What it uploads
does, as writes. Each person shows once, with what they do most (editing, then working, then reading), and each of
their agents shows apart, as "Ana's agent".

Only people who can read a workspace see who is in it. Someone taken out of a workspace leaves its list at once.

## From the terminal

```sh
fontego who                       # who is in your workspaces now, and what they are doing
fontego who notes                 # only in one workspace
fontego here notes clients/acme/  # show the others you are working there, for 15 minutes
fontego here notes plan.md --doing editing --minutes 30   # --doing: working, editing or reading
fontego here clear notes          # you are done
fontego events                    # what happens in your workspaces, as it happens
```

`fontego here` again renews your entry instead of adding another. `fontego events` prints one line per change, per
change in who is around, per change in your list of workspaces and per line of a top folder set or taken away; with
`--json`, one JSON object per line (changes
in your preferences and in people's accounts too), so a script or an agent can wait for the next change. It connects again by itself when the line drops.

## For agents

Before rewriting something others may be working on, an agent can look with `fontego who WORKSPACE --json`, and
while it works, say where with `fontego here WORKSPACE PATH`. Its writes already show it working for ten minutes, as
"Ana's agent". `fontego help --agent` says the same to the agent itself.

## In the API

- `GET /v1/events`: the stream the web app and `fontego events` read. See [The API](/guides/api/#live-events).
- `GET /v1/presence`: who is around, in every workspace you read, or in one with `?workspace=`.
- `PUT /v1/workspaces/{workspace}/presence`: show yourself there (`activity`, `path`, `minutes`; a client with tabs
  gives each its own `tab` id, renews it while the tab is seen, and a tab is in one workspace at a time).
- `DELETE /v1/workspaces/{workspace}/presence`: take it back (`?tab=` for one tab).

Announcing yourself isn't written to the access log: an open tab renews it every minute, and it changes nothing that
needs a record. Everything lives in the server's memory, so after a restart people show again as their tabs renew.
