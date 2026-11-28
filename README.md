# fontego-app

The Fontego server and its web app. Fontego hosts shared folders (workspaces) with permissions, history and sync, so
that each person can work on them with their own agent. Self-hosted: one container with its data in a volume.

```bash
docker compose up -d
docker compose exec server fontego-server init you@example.org   # prints a link to set the first admin's password
```

It needs `fontego-cli` next to this repo, which holds `@fontego/core`, the API contract shared with the clients. To
work on it, see `AGENTS.md`.

## License

The server and the web app are free software under the GNU Affero General Public License v3 (`LICENSE`). Anyone can
use, host and change Fontego, also commercially. If you offer a modified version to others over a network, give them
its source code. Your workspaces' files and data are yours: the license covers this code, not what you store with it.
Programs that only talk to Fontego through its API are not affected.

`fontego-cli` and `@fontego/core` are under the Apache License 2.0.

Copyright 2026 Joel Kassim Moratalla and the Fontego contributors (`NOTICE`). To contribute, see
`CONTRIBUTING.md`.
