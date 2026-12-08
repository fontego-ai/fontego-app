---
title: Connected apps
description: "Connect claude.ai, Claude Desktop and other MCP clients to Fontego with OAuth: what the page asks, what you give them, and how to see and disconnect them."
---

Some apps that speak MCP can't run a command or send a header of their own: claude.ai, Claude Desktop and the Claude
mobile app among them. They connect to Fontego with OAuth. The app sends you to a page of your Fontego, you choose what
it may reach and until when, and it gets an access of its own, which you see and disconnect at any time.

Agents on your own computer, such as Claude Code or Codex, don't need this: they work through your machine's session,
which `fontego login` opens ([The MCP](/guides/mcp/) says how each one connects).

## Connect claude.ai or Claude Desktop

1. In Claude, add a custom connector (in claude.ai, **Plugins › Add › Add custom connector**) with your Fontego's
   MCP address: its public URL followed by `/mcp`, such as `https://fontego.example.org/mcp`. The invitation mail
   gives it. A connector belongs to your Claude account, so claude.ai, Claude Desktop and the
   mobile app all get it.
2. Claude sends you to your Fontego. Sign in if you aren't already, and read what it asks (below).
3. Choose what it reaches and press **Allow**. The browser goes back to Claude, which is connected.

Claude calls your Fontego from Anthropic's cloud, not from your computer, so this only works with a Fontego on the
internet, over HTTPS on port 443 (see [For whoever runs the server](#for-whoever-runs-the-server)).

## What the page asks

- **Who asks.** The name the app gives itself, and the address its description lives at (`claude.ai`). That address is
  what Fontego checks: an app can call itself anything, but not live anywhere.
- **Where your answer goes.** Fontego sends your answer only to an address the app itself declares. If it goes
  somewhere else than where the app comes from, the page says so. If it goes back to this computer (an app running on
  it), the page warns that any program here could ask with that name: allow it only if you just started it.
- **What you give it:**
  - **Workspaces:** all of yours (now and the ones you join later), or only some. You always say: there is no default.
  - **Access:** only read, or also write files. It starts with only reading, as a token does; writing is offered
    only when the app asks for it, and you choose it.
  - **Ends in:** from 7 days to a year; 90 days unless you choose. Every connected app ends.

**Don't allow** sends the app back with a no. If something is wrong with the request (the app can't be found, or asks
to send your answer to an address it doesn't declare), the page says why and sends nothing back.

## What a connected app can do

What a [token](/guides/tokens/) can, and only through the MCP endpoint:

- In each workspace you gave it, what you can do there, up to reading or writing files. Never more than you: lose a
  workspace, and it loses it too. What it lists says both: `role` is what the app can do, and `personRole` your own
  role, when it is more, so your agent tells you what you are.
- Never manage a workspace (members, paths, its name), never write its protected paths (`AGENTS.md`, skills, agent
  rules), never touch your account, and never act as a server admin, even if you are one.
- Of the people here, it sees only you and the members of the workspaces it reaches; anyone else doesn't exist for it.
- Its access works only at your Fontego's MCP address: sent to the API directly, it gets 401 `mcp_only`.

Every change it writes says so in the history, with the app's name, and the access log notes its calls.

The app renews its access by itself, every hour, until its end. Each renewal uses a new secret; if an old one is used
again, someone else has a copy, and Fontego disconnects the app at once. Connect it again from the app.

## See and disconnect them

**Your account › Connected apps** lists yours, with what each reaches, when it ends and when it was last used. Or:

```sh
fontego account apps                   # what each reaches, when it ends, when it was last used
fontego account apps disconnect ID     # it stops at once
```

Disconnecting stops it at the next call. Changing your password doesn't disconnect your apps (nor your tokens):
disconnect them yourself if you think one shouldn't be there. A server admin who disables your account disconnects
them all.

A server admin sees and disconnects everyone's in **Admin › Sessions and tokens**:

```sh
fontego admin apps --user ana@example.org
fontego admin apps disconnect ID
```

## For whoever runs the server

- **On the internet, over HTTPS on port 443.** claude.ai connects from Anthropic's cloud and only to port 443. A
  Fontego on your network or on a laptop works for the agents there, but not for claude.ai.
- **`FONTEGO_PUBLIC_URL` is the address people type.** An app's access is for `<public URL>/mcp` and nothing else; if
  the public URL changes, the apps stop working and have to be connected again.
- **Behind an allowlist or an access gateway,** let Anthropic's outgoing addresses (listed in Anthropic's
  documentation) reach `/mcp`, `/.well-known/` and `/v1/oauth/token`. People's browsers reach `/oauth/authorize` and
  the web app as usual.
- **Fontego reads each app's description from the internet** when someone is shown its page: only over https, only
  from public addresses, without following redirects, 5 KB at most. It never reaches your private network for it.

### For whoever writes an MCP client

Fontego is an OAuth 2.1 authorization server as the MCP specification asks:

- its metadata at `/.well-known/oauth-authorization-server` (RFC 8414), with the issuer being the public URL;
- clients are known by their **client ID metadata document** (`client_id` is the https URL of a JSON document with
  `client_name` and `redirect_uris`), as public clients (`token_endpoint_auth_method: none`). There is no dynamic
  registration;
- the authorization code with PKCE (`S256` only), `resource` set to `<public URL>/mcp` (RFC 8707), the scopes `read`
  and `write`, and `iss` in every answer (RFC 9207);
- an access token of an hour, and a refresh token that rotates on every use (if the client's document lists the
  `refresh_token` grant); revocation at `/v1/oauth/revoke`.
