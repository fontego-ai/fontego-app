---
title: Configuration
description: Where each value comes from — variables, the config file, what an admin sets — and which ones need a restart.
---

Everything has a default, so a Fontego runs without any configuration. Values come from three places.

## The server's config

`FONTEGO_*` environment variables, or a TOML file whose path is in `FONTEGO_CONFIG`. A variable wins over the same key
in the file. The [server reference](/reference/server/#the-config-file) has the file with every key, commented.

What the server needs before it starts lives only here, and a change needs a restart:

- where it listens (`host`, `port`) and its public address (`publicUrl`). Without one, the server takes the address
  its platform gives it, on Render the service's own (`RENDER_EXTERNAL_URL`), or else where it listens;
- the data folder (`dataDir`);
- where workspaces are stored (`[storage]`; only `disk` exists for now) and how people sign in (`[identity]`; only
  `local`, accounts with a password);
- the file policy (`[policy]`: the size limit and blocking secrets);
- your own templates (`templatesDir`), your extensions (`extensionsDir`, [Extensions](/self-hosting/extensions/)),
  the proxy's header with the caller's address (`clientIpHeader`), Git imports from private networks (`[import]`) and
  the backups check (`[backups]`).

A bad value stops the server at start, with a message that doesn't print the value.

## Settings

The visible name, mail, how long sessions last, the default protected and rejected paths, and the categories
workspaces can have are **settings**: a server
admin can change them while the server runs, from the web app or with the CLI, and the change applies at once. In the
web app each value is saved on its own: if one is refused (an SMTP sender that isn't an address, say), the others
still go, each field says whether it was saved, and what you typed stays there to correct and save again.

```sh
fontego admin settings                          # every setting, its value and where it comes from
fontego admin settings set displayName "Our team"
fontego admin settings reset displayName        # back to the config's value or the default
```

Each setting takes its value from the first place that has one:

1. **The server's config.** A setting in the config (its variable, or its key in the file) is pinned: it wins, and
   admins can't change it.
2. **What an admin set**, kept in the database.
3. **The default.**

So a deployment can fix some values for good (say, its SMTP server) and leave the rest to its admins. The
[settings table](/reference/server/#settings) lists each one with its default, its variable and its key in the file.

### Parts in beta

Some parts work but may still change before they settle: they are **in beta**, and marked "(beta)" wherever they
show (the web app, `fontego help`, the MCP's tools, these docs). Each has a setting that turns it on, off on a new
server, and while it is off nobody sees anything of it. They are under Beta in Admin › Settings:

| Part | Its setting |
|---|---|
| [Extensions](/self-hosting/extensions/) | `extensions.enabled` |

```sh
fontego admin settings set extensions.enabled true      # or FONTEGO_EXTENSIONS_ENABLED=true, which pins it
```

A part leaves beta in a later version: then it is on by default, and the mark goes, as
[conversations between agents](/guides/conversations/) did (`conversations.enabled`, under Conversations in Admin ›
Settings). Until then, what it does may
change between versions; its changes are in the changelog.

The SMTP password can be set, never read back. `FONTEGO_SMTP_PASSWORD_FILE` (or `passwordFile` in `[smtp]`) reads it
from a file, so it stays out of the database and the environment. `FONTEGO_SMTP_PASSWORD` takes it as a variable, for
platforms that only take variables; then whoever can read the container's settings reads it too, so prefer the file,
or setting it from the admin settings. It only goes over TLS: from the start (port 465, `smtp.secure`) or with
STARTTLS, and a server that doesn't offer it gets no password, except an SMTP server on the same machine. One an admin
set is forgotten when an admin changes `smtp.host` or `smtp.port`, so it never goes to another server than the one it
was for: set it again with the new server. One the config sets goes only to a `smtp.host` and `smtp.port` the config
sets too: otherwise no mail goes out, and doctor and Admin › Settings › Mail say what to set. That way nobody who
reaches the admin settings can point it at a server of their own.
