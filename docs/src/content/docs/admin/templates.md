---
title: Templates
description: Start workspaces from a folder you prepare once, with its icon, its tags and a line for each of its top-level folders.
---

A template is a folder a new workspace starts from. The server ships the ones in `examples/` (today, `demo`: a
made-up bakery to try Fontego with), and each instance adds its own in the folder its config names as `templatesDir`
([Configuration](/self-hosting/configuration/)), one folder per template. One of yours with the same name as a
built-in one wins.

```sh
fontego workspace templates                      # each one, where it comes from, and what it brings
fontego workspace create acme --template client  # a server admin, through the API
fontego-server workspace create acme --template client
fontego-server init you@example.org --workspace notes --template demo
```

The web app offers them too: a server admin picks one under **New workspace**, and sees what it brings before
creating it.

## Its files

Everything in the folder comes in as the workspace's first commit, through the same checks as any write: secrets,
size and the paths the instance rejects. The template's own `.fontegoignore` files apply too, so caches or drafts can
sit in the folder without coming in. What is left out is listed with the reason. Whoever creates the workspace is its
admin, so the paths the instance protects (agent instructions, skills) come in.

## What it brings besides its files

A template can say what a workspace made from it starts with, in `.fontego/template.toml` inside its folder:

```toml
# What a workspace made from this template starts with, besides its files
icon = "briefcase"                      # one of `fontego workspace icons`
tags = ["client", "q4-planning"]        # written as tags are kept: lowercase words joined by dashes

[folders]                               # the line of each top-level folder
meetings = "One file per meeting, newest first."
proposals = "Drafts until a person sends them."
```

- **The file never comes in.** No workspace can hold a `.fontego` folder, so it is read when the workspace is made
  and left out without a word.
- **The icon and the tags** are the workspace's own from then on: its admins change them as any others
  ([Icon and tags](/admin/workspaces/#icon-and-tags)). What is given when creating wins over the template's, also to
  say none: `--icon none`, `--tags ""`.
- **The folder lines** go to the top-level folders that came in, as `fontego workspace folders set` would write them,
  by whoever creates the workspace ([What goes in each folder](/admin/workspaces/#what-goes-in-each-folder)). A line
  for a folder that the template's own rules left out isn't set.
- **Nothing else.** Not its category: categories belong to each instance, which may fix their list. The keys a
  template takes are `icon`, `tags` and `[folders]`; anything else is a mistake, and said so.

## A template with a mistake

A wrong `.fontego/template.toml` (an icon that isn't in the list, a tag that can't be one, a line for a folder the
template hasn't, a key it doesn't take) keeps the template from being used: creating a workspace from it is refused
with what is wrong (`invalid_template`), before anything is written. `fontego workspace templates` shows the problem
next to it, the web app doesn't offer it, and `fontego-server doctor` names every template with one.
