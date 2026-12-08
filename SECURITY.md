# Security

Fontego is self-hosted: every server is run by whoever installed it. This file is about flaws in Fontego's own code,
the server and the web app in this repository. A problem with one particular install goes to the people who run it.
The `fontego` command and `@fontego/core` are in [fontego-cli](https://github.com/fontego-ai/fontego-cli), which has
its own security policy.

## Supported versions

Until 1.0, fixes go into the latest minor line only: a fix for 0.4 comes as a new 0.4.x release and image. Each image
of a minor line (`ghcr.io/fontego-ai/fontego-server:0.4`) moves to its latest fix, so `docker compose pull` brings it.

| Version | Fixes |
|---|---|
| 0.4.x | Yes |
| 0.3.x | No: update to 0.4 |
| 0.2.x | No: update to 0.4 |
| 0.1.x | No: update to 0.4 |

## Reporting a vulnerability

Please don't open a public issue, a pull request or a discussion about it. Report it privately through GitHub:
**[Report a vulnerability](https://github.com/fontego-ai/fontego-app/security/advisories/new)**, in this repository's
Security tab. Only the maintainers see it.

It helps to include:

- what an attacker can do, and what they need first (an account, a role in a workspace, a connected app, nothing);
- the steps to reproduce it, against a server of your own, with the version (`fontego-server --version`, or the
  image's tag);
- whether you know of it being used.

What happens next: we confirm we got it, work on a fix with you in the private advisory, and tell you before it goes
out. Once a fixed version is published we publish the advisory, with a CVE when the flaw calls for one, and credit you
if you want to be credited.

Please test only against a server you run yourself, never against someone else's install, and don't access or change
data that isn't yours.

## Running it safely

What a public server needs (HTTPS, mail, backups, the address of the caller behind a proxy) is in
[Production](https://docs.fontego.ai/self-hosting/production/), and `fontego-server doctor` checks it.
