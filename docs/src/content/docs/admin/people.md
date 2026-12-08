---
title: People and accounts
description: Invite people, manage server admins, sessions, tokens and connected apps, and read who did what.
---

Each instance has its own accounts, and only a server admin brings people in: there is no sign-up page. Everything
here needs a server admin, in the web app or from the CLI. In the web app, People has the accounts (invite, admin
rights, name and email, disable, delete), and Admin the sessions, tokens and the calls to the API.

## Who sees whom

Everyone signed in sees every account that isn't disabled, in People (`fontego people`): its name, its email,
whether it is a server admin, and the workspaces it shares with them, with its role in each. Never a workspace they
aren't in. A server admin also sees disabled accounts, each account's status (active, invited, no password,
disabled), when it last used Fontego, all its workspaces and where it is signed in (`fontego people show EMAIL`).
Whoever reads a workspace sees its members' status and last activity too (`fontego members WORKSPACE`). Last activity
is kept to the minute.

A [token](/guides/tokens/) or a [connected app](/guides/connected-apps/) sees fewer: only the people of the workspaces
it reaches (their members, not in an archived one) and its own person, even a server admin's. To it, anyone else is
someone who doesn't exist: `fontego people show` answers 404, as for an address nobody has. `fontego people` says so
under the list, and the API's answer carries `seenBy`. What a workspace shows everyone who reads it (its members, who
made each change, who wrote in a conversation, who is in it now) a token that reads it sees too, as any reader does.

A person's photo goes with them: whoever sees them sees it. A disabled account's, only a server admin, in People;
where a workspace shows its members, its changes and who is in it, a disabled account shows the empty silhouette to
everyone.

## Invite someone

```sh
fontego admin users invite ana@example.org --name "Ana"
```

Ana gets a mail with a one-time link to choose her password (at least 8 characters), and the two ways to work with
it, so she can use either or both:

- **From her computer**, or with her AI agent there: install the `fontego` command, `fontego login` with this
  server's address and `fontego setup` ([The CLI](/guides/cli/)).
- **From claude.ai, Claude Desktop or another app**: add a custom connector with this server's MCP address, its public
  URL followed by `/mcp` ([Connected apps](/guides/connected-apps/)).

Without SMTP, the message waits in `fontego admin mail outbox` for you to pass the link on. `fontego admin users resend` sends a new link and the
earlier one stops working.

Links carry their secret after `#`, so it never reaches a server log, and the server keeps only a hash of it.

To give her access to a workspace: `fontego members set notes ana@example.org editor`
([Workspaces](/admin/workspaces/)).

## Passwords

- A person who forgot theirs asks for a link from the web app, or with `fontego password-reset EMAIL`. The answer
  is the same whether the address has an account or not.
- `fontego admin users reset-password EMAIL` sends someone a link.
- When nobody can sign in, or there is no mail, `fontego-server admin-link EMAIL` on the server's machine prints a link.

## Change someone's name or email

```sh
fontego admin users edit ana@example.org --name "Ana Ruiz" --email ana@new.example.org
```

The email is what they sign in with. A new one:

- can't be another account's, whatever its capitals;
- gets a notice by mail, and so does the old one (without SMTP, both wait in the outbox). The old address isn't told
  the new one: it may be a typo, someone else's;
- stops every link sent to the old address. If they hadn't set a password yet, a new invitation goes to the new
  address instead of its notice;
- keeps their sessions and tokens open: they are the same person, and prove it with their password. Their CLI shows
  the new address after its next renewal.

Changing only its capitals changes how it is written, nothing else. The history keeps the address each commit was
written with; what ties a commit to a person is their id, which every commit the server writes carries (`User-Id`).
People change their own name in Your account, or with `fontego account set --name`.

## Someone's photo

Each person puts their own photo, in Your account or with `fontego account set --photo FILE`. A server admin can take
one away, on the person's page in the web app or with:

```sh
fontego admin users edit ana@example.org --photo none
```

but never put one. They aren't told by mail: they see the silhouette in its place. Photos live in the server's
database with the accounts (the square the server made, 256 pixels in WebP, some 10 KB each), so a backup of
`gate.db` carries them; deleting an account deletes its photo.

Every command here takes someone's email or their id.

## Server admins

`fontego admin users grant-admin EMAIL` and `revoke-admin EMAIL`. The last server admin can't be removed.

## Leaving

- `fontego admin users disable EMAIL` stops someone from signing in and closes their sessions and tokens; `enable`
  lets them back.
- `fontego admin users remove EMAIL --yes` deletes the account at once. Its history stays.

## Sessions

Every browser and CLI that signs in opens a session, which ends when it goes unused for some days, or at a maximum age:
30 and 90 days by default, set apart for the web and the CLI with the `sessions.*` settings
([Configuration](/self-hosting/configuration/)). Lowering either shortens open sessions at once.

```sh
fontego admin sessions --user ana@example.org
fontego admin sessions close ID
```

Everyone sees, renames and closes their own with `fontego account sessions`, and in Your account in the web app. A
server admin closes other people's sessions, but only their owner renames them.

## Tokens

Tokens are for CI and scripts; machines and their agents sign in as their person instead. Each person makes their own
([Tokens](/guides/tokens/)): each ends, a year after it is made at the latest, reaches some of their workspaces or all
of them, and only reads unless it also writes. A token is never more than its person, and never acts as a server
admin, even a server admin's. **Admin › Sessions and tokens** lists everyone's that still work, with what each
reaches, when it ends, when it was last used and who made it.

```sh
fontego admin tokens --user ana@example.org
fontego admin tokens revoke ID
fontego admin tokens create ana@example.org "Backup job" --workspaces notes --days 30   # for Ana, who gets an email
```

A token made for someone follows the rules of their own: only workspaces they are members of, an end, and the same
limit of 50. They are told by email, since it works as them without their password, and their list says who made it.
A token is shown once, and the server keeps only its hash and its first characters. Making and revoking one stay in
the access log, with which token (`fontego admin audit`).

Tokens from before tokens had an end became their person's, reaching everything and writing, for a year from the
upgrade. `fontego admin users add EMAIL` creates an account without a password, whose tokens a server admin makes.

## Connected apps

Apps such as claude.ai connect with OAuth, and each person chooses, on a page of this Fontego, what an app reaches and
until when ([Connected apps](/guides/connected-apps/)). **Admin › Sessions and tokens** lists everyone's that still
work, and a server admin disconnects any:

```sh
fontego admin apps --user ana@example.org
fontego admin apps disconnect ID
```

A connected app follows a token's rules: never more than its person, never a server admin, an end of a year at most.
Disabling an account disconnects its apps; disconnecting one stays in the access log, with which app.

## Who did what

```sh
fontego admin audit --user ana@example.org --since 2026-11-01   # the access log
fontego admin audit changes --workspace notes                   # who wrote each commit
```

Both note the agent when a call came from one. The change log names the session or token each commit was written
with, even when two tokens share a label: every commit the server writes also carries, in its last lines, the ids of
the person and of their session or token (`User-Id`, `Session-Id`, `Token-Id`). If the server can't log a change after
the commit is in (a full disk, a crash), the write still stands, and its row is rebuilt from those ids before the
next write to that workspace and when the server starts. A workspace imported with its history counts as one change
of whoever imported it; the commits it brought keep their own authors.

Anyone can see the changes in the workspaces they read, by person too (`fontego activity --person EMAIL`): the change
log is what tells them apart by account, so a change keeps its person when their email changes
([History and activity](/guides/activity/)).
