# fontego-app

The Fontego server and its web app. Fontego hosts shared folders (workspaces) with permissions, history and sync, so
that each person can work on them with their own agent. Self-hosted: one container with its data in a volume.

```bash
docker compose up -d
docker compose exec server fontego-server init you@example.org   # prints the first admin's token
```

It needs `fontego-cli` next to this repo, which holds `@fontego/core`, the API contract shared with the clients. To
work on it, see `AGENTS.md`.
