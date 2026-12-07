#!/usr/bin/env bash
# What Glama runs to check Fontego's MCP (see install.sh for the listing's settings): a throwaway Fontego on loopback,
# with the demo workspace and a token for its admin, and then its MCP over stdio through `fontego mcp proxy`. Only the
# MCP goes to stdout; the server's log goes to stderr. Nothing to configure, and never for real use: the data lives in
# a temporary folder that goes away with the container.
set -euo pipefail

app=$(cd "$(dirname "$0")/../.." && pwd)
cli=$(cd "$app/.." && pwd)/fontego-cli
# Bun's options keep it from loading the bunfig.toml and .env of the folder it runs in.
bun=(bun --no-env-file --config=/dev/null)
port=${FONTEGO_PORT:-8740}
export FONTEGO_DATA_DIR=$(mktemp -d) FONTEGO_HOST=127.0.0.1 FONTEGO_PORT=$port

token=$("${bun[@]}" "$app/server/src/main.ts" init checks@example.org --display-name Fontego \
  --workspace notes --template demo --token --json |
  "${bun[@]}" -e 'process.stdout.write(JSON.parse(await Bun.stdin.text()).token)')

"${bun[@]}" "$app/server/src/main.ts" serve >&2 &
for _ in $(seq 150); do
  if "${bun[@]}" -e "fetch('http://127.0.0.1:$port/v1/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"; then
    break
  fi
  sleep 0.2
done

export FONTEGO_URL=http://127.0.0.1:$port FONTEGO_TOKEN=$token
exec "${bun[@]}" "$cli/cli/src/main.ts" mcp proxy
