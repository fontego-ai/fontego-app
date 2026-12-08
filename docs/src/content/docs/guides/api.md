---
title: The API
description: "How to call the Fontego API: tokens, errors, headers and the index every server publishes."
---

Everything goes through one HTTP API under `/v1`: the web app, the CLI and your own scripts use the same routes, with
the same rules. Every route is in the [API reference](/reference/api/).

## The index

A running server describes itself:

- `GET /v1`: every route, who may call it, the command that uses it, and the JSON Schema of its query and body.
- `GET /v1/commands`: the commands it declares for the CLI.
- `GET /v1/health`: for monitoring and load balancers.

## Authentication

Send a token in the `Authorization` header:

```sh
curl -H "Authorization: Bearer $FONTEGO_TOKEN" https://fontego.example.org/v1/workspaces
```

- **Your tokens** ([Tokens](/guides/tokens/)), for CI and scripts, are made from a session (`POST /v1/me/tokens`).
  Each reaches some workspaces or all of yours, only reads unless it also writes, and ends; every answer to one carries
  `fontego-token-expires`, its end. A token works only inside workspaces: the routes of your account, of the web app
  and of server admins answer it 403 `token_not_allowed`.
- **A CLI's session** signs in with OAuth for native apps (an authorization code with PKCE, or the device flow) and gets
  an access token that lasts an hour, plus a refresh token that is swapped for a new one on every use. A refresh token
  used twice closes the session.
- **A connected app** (claude.ai, another MCP client; [Connected apps](/guides/connected-apps/)) gets, through the same
  OAuth server, an access token for the MCP endpoint only: sent to `/v1`, it answers 401 `mcp_only`.

The web app uses a session cookie instead. With the cookie, every change also needs the header
`X-Requested-With: fontego-web`, which a page on another site can't send.

## Requests

- A JSON body needs `Content-Type: application/json`; otherwise the answer is 415.
- `fontego-agent: NAME` says which agent makes the call. The logs and the commits note it; it grants nothing.

## Answers and errors

Errors come as:

```json
{ "error": { "code": "not_found", "message": "…", "hint": "what to do next" } }
```

| Status | When |
|---|---|
| 401 | no token, or one that isn't valid any more; `token_expired` when a token ended, with how to make another; `mcp_only` for a connected app's token, which works only on the MCP endpoint |
| 403 | signed in, but not allowed (a reader writing, a non-admin on an admin route); with a token or a connected app, `token_scope` (it only reads) or `token_not_allowed` (only a session does that) |
| 404 | not found, also for a workspace you aren't a member of, or that your token doesn't reach |
| 409 | a conflict: the file changed meanwhile, or the workspace is archived |
| 413 | a body bigger than the endpoint takes (`body_too_large`: a MiB, except change sets, files and photos, which take twice the largest file), or a photo over its limits (`photo_too_large`) |
| 415 | a body without `Content-Type: application/json`, or a photo that isn't a PNG, JPEG or WebP (`unsupported_photo`) |
| 422 | refused content: a protected or rejected path, a secret, a file too big, a photo that can't be read |
| 429 | too many anonymous calls or failed sign-ins from your address (a credential that doesn't work counts as none) |
| 503 | the server is busy checking passwords, reading photos or taking in other large uploads; try again |

Lists that go by date come a page at a time. `GET /v1/activity` answers with `next`: pass it as `cursor` for the
older ones, until it is `null`. A cursor only says where a page ends, so changes that come in meanwhile never move the
pages already read; one with an older date (a history imported meanwhile) lands among them, and shows from the newest
page again. `GET /v1/workspaces/{workspace}/history` pages the same way (`limit`, 50 by default and at most 500): its
cursor keeps the commit the first page started from, so it never repeats or skips one, and it is refused (400
`invalid_cursor`) for another file or folder than the one it was given for, or together with `rev`.

`GET /v1/people` lists everyone with an account here for a session, and for a token or a connected app only its
person and the members of the workspaces it reaches, saying so with `seenBy` (`token` or `app`); anyone else is a 404
for it, as an address nobody has.

Answers that name people say where each one's photo is: `photoUrl`, a path on the same server (`/v1/people/{person}/photo?v=…`)
to fetch with the same credential, or `null`. Its address changes when the photo does, so it can be kept for good.
A photo is sent as the image file's bytes in base64: `PATCH /v1/me` with `{"photo": "…"}`, or `null` to remove it.

Every answer carries a `fontego-commands` header with the version of the server's commands, so a client knows when its
saved copy is stale.

## Live events

Two streams of server-sent events:

- `GET /v1/events`, yours: what the web app and `fontego events` read. First `ready`, with `heartbeat` (how often the
  server sends something) and `presence` (who is around in the workspaces you read). Then `commit` for every change
  in a workspace you read, `presence` with the whole list of a workspace each time it changes, and `workspaces` when
  your list of workspaces changes (you were added or taken out, your role changed, one was renamed, archived or
  deleted, its tags renamed): read `GET /v1/workspaces` again. `folders`, with its `workspace`, when the line of one
  of its top folders is set or taken away: read `GET /v1/workspaces/{workspace}/folders` again. Two more carry
  nothing but their name: `preferences` when your own
  preferences change (a pin, grid or tree, from another browser or the CLI; only to your sessions, never to a token),
  to read `GET /v1/me/preferences` again, and `people` when an account changes (someone new, a name, an email or a
  photo, a server admin made or no longer one, disabled, enabled, removed, a password set), to everyone, to read
  `GET /v1/people` again if you show it.
- `GET /v1/workspaces/{workspace}/events`, a workspace's: `ready`, then one `commit` per change. `fontego watch` uses
  it to sync as soon as someone else changes something.

Access is checked as each event goes out, not only when the stream opens: taken out of a workspace, you stop getting
its events at that moment, and a workspace's stream ends when you can no longer read it. A stream also ends once its
session is closed or its token revoked. There is no replay of what was missed during a cut: on every `ready`, read
again what you show (the `head` of each workspace in `GET /v1/workspaces` says which changed). If you hear nothing for
two and a half heartbeats, take the line as dead and connect again.

Each person has at most 8 streams of their own and 32 of workspaces open; past that, their oldest one closes, so a
connection left half open (a computer that went to sleep) never locks anyone out. The stream that goes gets a last
`closed` event saying why: connecting again at once would close another one, so wait, or close what you don't use. A client that stops reading is let
go before the server holds a megabyte for it. Who is in each workspace, and how to show yourself, is in
[Who is here](/guides/live/).
