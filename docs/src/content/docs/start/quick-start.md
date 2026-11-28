---
title: Quick start
description: A Fontego on your machine in Docker, a first workspace, and a synced copy of it.
---

This runs a Fontego in Docker on your machine, with a first workspace filled from the sample template, and syncs it
into a local folder. It takes a few minutes.

You need Docker with Compose, and npm for the CLI (on Linux and macOS, curl will do).

## 1. Start the server

Every release has a `compose.yaml` that runs the server's image. Put it in a folder of its own and start it:

```sh
mkdir fontego-server && cd fontego-server
curl -fsSLO https://github.com/fontego-ai/fontego-app/releases/latest/download/compose.yaml
docker compose up -d --wait
```

It listens on `http://localhost:8740`, only on this machine. The data lives in a Docker volume. The install is the
Compose project `fontego-server`, after its folder; if this machine already runs another Fontego, see
[Two on one machine](/self-hosting/install/#two-on-one-machine) first.

## 2. Set it up

`fontego-server init` creates the server admin and the first workspace:

```sh
docker compose exec server fontego-server init you@example.org --workspace notes --template demo
```

It prints a link to choose your password: open it, and you are in the web app. Running it again changes nothing that
is already there, but prints a new link while you have no password, and the one before stops working. With `--token`
it also prints a token for scripts and CI ([Tokens](/guides/tokens/)).

## 3. Install the CLI

```sh
npm i -g fontego
fontego version
```

Without npm, on Linux or macOS: `curl -fsSL https://fontego.ai/install.sh | sh`. More in [The CLI](/guides/cli/#install).

## 4. Sign in and sync

```sh
fontego login http://localhost:8740
fontego clone notes
cd notes
```

`fontego login` opens the browser, where you are already signed in: approve this computer there.

`notes` is now an ordinary folder. Change a file, then:

```sh
fontego status   # what you changed
fontego sync     # send it up and bring down everyone else's changes
```

Or leave `fontego watch` running, and it syncs seconds after every edit.

## Next

- [How it works](/start/how-it-works/): workspaces, roles, history and conflicts.
- [Install it for real](/self-hosting/install/), behind HTTPS, and [what production needs](/self-hosting/production/).
- [Synced folders](/guides/sync/) and [using Fontego from an agent](/guides/agents/).
- [Run it from source](/self-hosting/install/#from-source), to work on its code.

To take the test install down with its data: `docker compose down -v`, in `fontego-server`. The image stays for
the next time; `docker image rm ghcr.io/fontego-ai/fontego-server:0.1` removes it.
