---
title: Tokens
description: "Tokens for CI and scripts: make one, choose what it reaches and when it ends, use it, revoke it. Your computers and their agents sign in instead."
---

A token lets something that runs without you, a CI job or a script, use Fontego as you. Each person makes their own,
and each one ends, reaches only the workspaces you choose, and only reads unless you say it also writes.

## Machines sign in; tokens are for automations

A computer you or your agent work on doesn't need a token: it signs in as you.

```sh
fontego login https://fontego.example.org
```

It opens the browser where you approve this machine. Where there is no browser to open (a server, a container, over
SSH) it shows a short code instead: type it in a browser anywhere, on your laptop or your phone. Each machine is then a
session of yours, under its name, in Your account and in `fontego account sessions`, and you can sign it out there at
any moment. A session that is used doesn't end by itself until the instance's maximum (90 days by default); then
`fontego login` asks for a code again. Nobody copies a secret from one place to another.

A token is for what runs where nobody can approve anything: a CI pipeline, a scheduled script, a webhook.

An app like claude.ai or Claude Desktop doesn't need one either: it connects with OAuth, and you give it what it reaches
on a page of your Fontego ([Connected apps](/guides/connected-apps/)).

## Make one

In the web app: **Your account › Tokens**. Or from a computer where you are signed in:

```sh
fontego account tokens create "Deploy the website" --workspaces website --write --days 30
```

- **Its name** says what it is for, so you know it in the list.
- **Which workspaces:** `--workspaces A,B` names them; `--all` is every workspace you are a member of, now and later.
  There is no default: you always say.
- **Read or write:** a token only reads unless you add `--write`.
- **When it ends:** `--days N`, from 1 to 365; 90 when you don't say. Every token ends, a year after it is made at
  the latest.

The answer shows the token once. Copy it then: the server keeps only its hash and its first characters, which is what
the list shows to tell it apart (`fontego_pat_7f8e3Q…`). You can have up to 50 that still work.

## Use it

```sh
FONTEGO_URL=https://fontego.example.org FONTEGO_TOKEN=fontego_pat_… fontego clone website
```

or, to call the API yourself, `Authorization: Bearer fontego_pat_…` (see [The API](/guides/api/)), which also connects an
MCP client to the Fontego's `/mcp` (see [MCP](/guides/mcp/#with-a-token)). In a CI system,
keep it in its secrets, never in a file of the workspace: a token written into a workspace is refused as a secret.

Every commit made with a token says so, with its name, and the access log notes it too.

## What a token can't do, and why

A token can do in each of its workspaces what you can, up to what it says: read, or also write files. Never more:

- **Nothing outside its workspaces.** One out of its list is, for the token, as if it didn't exist (404). If you lose a
  workspace, your tokens lose it too.
- **Only the people of its workspaces.** `fontego people` with a token lists you and the members of its workspaces,
  and says so; anyone else is, for the token, someone who doesn't exist. Signed in, you see everyone with an account
  ([who sees whom](/admin/people/#who-sees-whom)).
- **No managing a workspace:** members, protected and rejected paths, its name or its folders. A write token writes
  files, and that's all.
- **No protected paths** (`AGENTS.md`, skills, agent rules), even if you are the workspace's admin. Those files tell
  everyone's agents what to do, and a token is the credential most likely to leak, from a CI log or a script.
- **Nothing of a server admin**, even if you are one, and nothing of your account: no tokens, sessions, name or
  preferences, and it can't open the web app. Those need you, signed in: `fontego login`, or the web app.

When a token tries, the answer says why and what to do: `token_scope` (it only reads: make one with `--write`) or
`token_not_allowed` (sign in as yourself).

## When it ends

`fontego account tokens` and Your account say when each ends and how long is left; the last week is marked. Every
answer to a token says when it ends (the header `fontego-token-expires`), and in its last week `fontego` says so on
each run, where a CI log shows it. A week before, you get an email too.

Once it ended, it answers 401 `token_expired`, with how to make another. Make the new one before, and put it where the
old one is.

## Revoke one

```sh
fontego account tokens            # yours: what each reaches, when it ends, when it was last used
fontego account tokens revoke ID  # it stops working at once
```

Or **Revoke** in Your account. A server admin sees and revokes everyone's in **Admin › Sessions and tokens**, and can
make one for someone with the same rules (`fontego admin tokens create`; that person gets an email): see
[People and accounts](/admin/people/).
