#!/usr/bin/env bash
# Glama's build for Fontego's listing (glama.ai/mcp/servers/fontego-ai/fontego-app). Glama builds an image from what
# its admin page says, not from a Dockerfile here: it clones this repository into /app, runs the build steps, and starts
# the command behind its mcp-proxy, which turns a stdio MCP server into HTTP to list its tools. The listing's settings:
#
#   Build steps:    ["bash scripts/glama/install.sh"]
#   CMD arguments:  ["bash", "scripts/glama/start.sh"]
#   Environment variables schema: none needed
#
# This is the build step: Bun (the one package.json names, engines.bun), and fontego-cli at the commit this server is
# made with (fontego-cli.ref), next to this repository as in a checkout (the `core` link points there), with the
# dependencies of both. Glama's image has git and Node. Try it with scripts/glama/Dockerfile, which stands in for that
# image.
set -euo pipefail

app=$(cd "$(dirname "$0")/../.." && pwd)
cli=$(cd "$app/.." && pwd)/fontego-cli

bun=$(node -p 'require(process.argv[1]).engines?.bun' "$app/package.json")
[[ "$bun" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "error: package.json names no Bun (engines.bun): '$bun'" >&2; exit 1; }
npm install --global --no-fund --no-audit "bun@$bun"
if [ ! -d "$cli/.git" ]; then
  git clone --quiet https://github.com/fontego-ai/fontego-cli.git "$cli"
fi
git -C "$cli" -c advice.detachedHead=false checkout --quiet "$(cat "$app/fontego-cli.ref")"
(cd "$cli" && bun install --production --frozen-lockfile)
(cd "$app" && bun install --production --frozen-lockfile)
