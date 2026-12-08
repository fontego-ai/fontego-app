---
title: The CLI
description: Install fontego, sign in to one or several Fontegos, and find your way around its commands.
---

`fontego` is how people, agents and scripts use a Fontego from a terminal: sign in, explore workspaces, keep folders in
sync, write single files and run the instance. It can do anything the web app can.

## Install

With npm, on any system:

```sh
npm i -g fontego
```

With Homebrew, on macOS and Linux:

```sh
brew install fontego-ai/tap/fontego
```

With Scoop, on Windows:

```powershell
scoop bucket add fontego https://github.com/fontego-ai/scoop-bucket
scoop install fontego/fontego
```

Or, on Linux and macOS without a package manager:

```sh
curl -fsSL https://fontego.ai/install.sh | sh
```

Every way gives you the same single executable, which needs neither Bun nor Node (with npm, a small Node launcher runs
it). There is one for Linux and macOS, on x64 and arm64, and for Windows on x64. The script puts it in `~/.local/bin`
without asking for sudo, after checking it against the release's checksums (Homebrew and Scoop check them too);
`FONTEGO_INSTALL_DIR` puts it elsewhere and `FONTEGO_VERSION` picks a version. The executables are also on the
[releases page](https://github.com/fontego-ai/fontego-cli/releases), with their `SHA256SUMS`; each was tried on its own
system before its release, and GitHub attests where it was built: `gh attestation verify FILE --repo
fontego-ai/fontego-cli`. On macOS, the one for Apple silicon is signed ad hoc and the Intel one isn't signed; neither
is notarized, so macOS may refuse to open one downloaded with a browser, which marks it as downloaded: take the mark
away with `xattr -d com.apple.quarantine fontego` (Homebrew, npm and the script don't put it). Check it works with
`fontego version`. Update it the way you installed it: `brew upgrade fontego`, `scoop update fontego`,
`npm i -g fontego`, or the script again. Homebrew and Scoop have each version minutes after its release.

In a container, for CI jobs and machines without Node, the image `ghcr.io/fontego-ai/fontego` has the same executable
(Linux, x64 and arm64) and works in `/work`; give it the address and a token ([Tokens](/guides/tokens/)). It keeps its
configuration in `/config`, the record of this machine's copies included, and `sync` and `watch` only run in those.
Each run is a new container, so give it a volume there, or a copy cloned in one run won't sync in the next:

```sh
docker run --rm -e FONTEGO_URL=https://fontego.example.org -e FONTEGO_TOKEN -v fontego:/config -v "$PWD:/work" \
  ghcr.io/fontego-ai/fontego clone handbook
docker run --rm -e FONTEGO_URL=https://fontego.example.org -e FONTEGO_TOKEN -v fontego:/config -v "$PWD:/work" \
  -w /work/handbook ghcr.io/fontego-ai/fontego sync
```

It runs as any user, as the owner of the folder it mounts in a CI job (`--user "$(id -u):$(id -g)"`), with the image
0.4.1 or later.

Then teach the AI agents on your machine to use it, with `fontego setup` (see [Agents](/guides/agents/)).

## Sign in

```sh
fontego login https://fontego.example.org
```

It opens the browser, where you sign in and authorize this machine, and waits. On a machine without a browser to open
(a server, a container, over SSH) it shows a code to type in a browser anywhere instead (ask for that with `--device`
anywhere else). For scripts and CI, `--token TOKEN` signs in with one of your tokens ([Tokens](/guides/tokens/));
`--token -` reads it from stdin, so it shows neither in `ps` nor in the shell's history.

Each machine is one of your sessions, named after the computer in Your account and in `fontego account sessions`.
`--name "Work laptop"` gives it another name (the page that approves it says that name), and so does
`fontego account sessions rename ID NAME` later, also in Your account. Signing in again from the same machine keeps
the name its session had.

The address is an `https://` one. Plain `http://` works only on this machine (`localhost`, `127.0.0.1`): to another
machine, passwords and tokens would cross the network unencrypted, so fontego refuses it unless you accept that with
`--allow-http` (remembered for that Fontego), or `FONTEGO_ALLOW_HTTP=1` for `FONTEGO_URL`. fontego follows no
redirect: sign in with the address the server answers on.

Sessions last as long as the instance says (by default they end after 30 days unused, or at 90 days), and renew by
themselves while you use them. `fontego logout` closes the session on the server too, and says so when it can't (the
server didn't answer) or when what it leaves is a token, which works until it is revoked.

## Several Fontegos

One machine can be signed in to several instances, each under a short alias:

```sh
fontego sessions                 # each Fontego of this machine, its account and when its session ends
fontego use work                 # the one commands go to by default
fontego workspaces --instance home
fontego sessions rename fontego-example work
fontego login https://fontego.example.org --alias work   # signing in again with --alias renames it too
```

A command goes to the instance named by `--instance`, else `FONTEGO_INSTANCE`, else the instance of the synced folder
it runs in, else the default. `FONTEGO_URL` with `FONTEGO_TOKEN` overrides all of that with a server and a token,
without saving anything.

The list of instances (`$XDG_CONFIG_HOME/fontego/config.json`) holds no secrets. Credentials go to the system's
keychain, or to `credentials.json` (mode 0600) where there is none.

## Your account and the people here

```sh
fontego account                         # who you are here, and the session or token in use; the same as whoami
fontego account set --name "Ana Ruiz"   # your name, as others see it
fontego account set --photo me.jpg      # your photo, beside your name; --photo none removes it
fontego account sessions                # where you are signed in: each browser and CLI, this one marked
fontego account sessions rename ID "Work laptop"   # tell your machines apart
fontego account sessions close ID       # sign one of them out, at once
fontego account tokens                  # your tokens for CI and scripts: what each reaches, when it ends
fontego account tokens create NAME --workspaces A,B [--write] [--days N]
fontego account tokens revoke ID        # it stops working at once
fontego people                          # everyone with an account here, and the workspaces you share
fontego people show ana@example.org     # one person
fontego people photo ana@example.org > ana.webp   # their photo, if they have one
```

**Your photo** is optional: without one, an empty silhouette shows where it goes, never your initials. It can be a
PNG, a JPEG or a WebP of up to 20 MB and 50 megapixels (an SVG never, since it can carry code). What is kept is a
square, 256 pixels a side, upright, and nothing else the file carried: where it was taken, the camera and any other
data inside are gone. Everyone signed in here sees it beside your name: in People, a workspace's members, its changes
and who is in it. The changes of your agents keep the agent's mark, not your photo.

In the web app, Your account lets you choose the square before you save it: drag the photo, and zoom with the slider,
the wheel or two fingers (or the arrow keys, + and −). From the CLI, the server keeps the square in the middle of the
file, and a square file whole. To keep another part, crop it square first, in any photo editor, or with ImageMagick:

```sh
magick me.jpg -auto-orient -crop 1800x1800+400+0 +repage me-square.jpg   # 1800 pixels a side, 400 from the left, at the top
fontego account set --photo me-square.jpg
```

Closing the session this CLI uses signs it out: the next command asks you to sign in again. Your email is what you
sign in with, so only a server admin changes it ([People and accounts](/admin/people/)). Wherever a command names a
person, it takes their email or their id, which never changes.

## Commands

```sh
fontego help                 # every command you can run on this Fontego
fontego help sync            # one command: its arguments, options and the call it makes
fontego help --agent         # a guide for agents, in Markdown
```

Some commands are built into the CLI: signing in, and everything about synced folders. The rest come from the server:
each instance publishes its commands, and the CLI learns them when it signs in and whenever they change. So
`fontego help` always shows what your Fontego can do, and admin commands appear only for server admins.

Every command accepts `--json`. For commands that come from the server, it prints exactly what the API answered.
With `--json` nothing is ever asked (a secret left out has to come on stdin), help comes as `{"help": ...}`, and an
error as `{"error": {"code", "message", "hint"}}`. An option that reads a file of this machine (`--photo FILE`,
`--edits FILE`) reads stdin when given `-`. Exit codes, for scripts:

| Code | Means |
|---|---|
| 0 | Done |
| 1 | An error: a command used the wrong way, a folder another `fontego` is working in, a damaged `.fontego/state.json`... The hint says what to do |
| 2 | Not signed in, or the session or token was refused |
| 3 | Not found |
| 4 | A conflict: the file changed since you read it, the name is taken, the text to edit isn't there exactly once... |
| 5 | Not allowed: your role, a token's reach, or the rules (a protected or rejected path, a secret, a file too big, an archived workspace); or a synced folder that isn't [one of this machine's copies](/guides/sync/#your-machines-copies) |
| 6 | The server can't be reached, or is too busy to answer now, or the system keychain with your sign-in isn't open yet: try again later |
| 7 | A sync that left something new undone: a file refused for the first time, something that couldn't be read, changes that still wait, or deletions held back because many files went at once ([Sync](/guides/sync/#when-many-files-disappear-at-once)). The report says what (`"complete": false`), and the next sync tries again. A file refused before, unchanged, is listed in `setAside` and doesn't make it 7 ([Sync](/guides/sync/#skipped-files)) |

Dates and times are written in your computer's time zone, the same way whatever its language: `2026-11-22 17:55`
(`17:55:12` in the lines of `watch` and `events`). With `--json` they are ISO 8601 in UTC, as the API gives them. On a
terminal narrower than a table, its widest columns wrap in place; piped or into a file, one row per line.

### Leaving something out

At a terminal, a command you run without an argument it needs asks for it instead of failing. A workspace, a person,
a role, a setting or one of your Fontegos is picked from a list: the arrow keys move, typing filters (or type the
number next to a row), Enter picks and Esc cancels, with nothing changed. Anything else is typed. Afterwards the CLI
shows the whole command, so you can type it next time or hand it to an agent:

```sh
fontego members set notes
# EMAIL: bruno@example.org
# ROLE: editor
# Same as: fontego members set notes bruno@example.org editor
```

Only a person is asked. With `--json`, without a terminal, in CI, with `FONTEGO_NO_INPUT=1`, or when an agent runs
the CLI (even in a terminal of its own), nothing is: the command fails with its usage line and, when the values are
known on the spot, what they can be (`ROLE: reader, editor, admin.`). `fontego help COMMAND` lists them too.

`fontego open [WORKSPACE]` opens the web app in the browser, already signed in. If that browser is signed in as
someone else, the page asks which of the two to go on with, so a link someone sends you can't switch your browser to
their account.

## Your preferences

What you pin in the web app's sidebar and whether you see a workspace's files as a grid, a tree or a view an
[extension](/self-hosting/extensions/) adds (`fontego extensions` lists them) are kept with your account, so they are
the same in every browser:

```sh
fontego preferences                   # each one, and whether you set it
fontego pin handbook                  # at the end of your pinned workspaces
fontego unpin handbook
fontego preferences set filesView tree
fontego preferences set pinned "notes,handbook"   # the whole list, in its order
fontego preferences reset filesView   # back to its default
```

Only workspaces you see can be pinned. One you stop seeing (you leave it, or it is archived) stops showing among
your pins.

Every command, with all its options: [CLI reference](/reference/cli/).
