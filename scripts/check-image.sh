#!/usr/bin/env bash
# Checks the server's image as it will be published, from the outside, before anything goes to a registry. It starts
# the image with an empty volume, waits for its health check, runs the first run without questions (an admin, a
# workspace from the demo template, a token) and asks doctor; and, in another container, the first run as the server
# starts (FONTEGO_INIT_ADMIN), with the link in its log. Given the fontego command's image too, it uses that one
# as a CI job would: as the calling user, with FONTEGO_URL and FONTEGO_TOKEN, and its /config in a folder that lasts
# from one run to the next, it clones the workspace, sends a change and reads it back from the server. Everything it
# starts is removed at the end.
#
#   scripts/check-image.sh SERVER_IMAGE [CLI_IMAGE]
#
# The release workflow (.github/workflows/image.yml) runs it on the images it is about to publish. The same by hand:
#   docker build --build-context fontego-cli=../fontego-cli -t fontego-server:check .
#   docker build -t fontego:check ../fontego-cli
#   scripts/check-image.sh fontego-server:check fontego:check
#
# Needs docker, jq and python3 (for a free port).
set -euo pipefail
[[ $# -ge 1 ]] || { echo "usage: $0 SERVER_IMAGE [CLI_IMAGE]" >&2; exit 2; }
SERVER_IMAGE=$1
CLI_IMAGE=${2:-}
NAME=fontego-check-$$
WORK=$(mktemp -d "${TMPDIR:-/tmp}/fontego-check-XXXXXX")
# The server listens inside on the same port it is published on, so the public URL works from both sides: doctor,
# inside, checks it too.
PORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
URL="http://127.0.0.1:$PORT"

cleanup() {
  local code=$?
  if [[ $code -ne 0 ]]; then
    echo "--- the server's log" >&2
    docker logs --tail 50 "$NAME" >&2 2>&1 || true
  fi
  docker rm -f -v "$NAME" "$NAME-start" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit $code
}
trap cleanup EXIT
start=$(date +%s)
step() { printf '%4ss  %s\n' "$(($(date +%s) - start))" "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }

step "start $SERVER_IMAGE on $URL, with an empty volume"
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:$PORT" \
  -e FONTEGO_PORT="$PORT" -e FONTEGO_PUBLIC_URL="$URL" "$SERVER_IMAGE" >/dev/null
for _ in $(seq 120); do
  health=$(docker inspect -f '{{.State.Health.Status}}' "$NAME")
  [[ $health == healthy ]] && break
  [[ $(docker inspect -f '{{.State.Running}}' "$NAME") == true ]] || fail "the server stopped"
  sleep 0.5
done
[[ $health == healthy ]] || fail "the server isn't healthy after a minute ($health)"

step "first run, without questions: an admin, a workspace from the demo template, a token"
docker exec "$NAME" fontego-server init admin@example.org --workspace notes --template demo --token --json \
  >"$WORK/init.json" || { cat "$WORK/init.json"; fail "init"; }
TOKEN=$(jq -r .token "$WORK/init.json")
[[ $TOKEN == fontego_* ]] || fail "init gave no token"
[[ $(jq .workspace.imported.files "$WORK/init.json") -gt 0 ]] || fail "the workspace came in empty"

step "doctor: it works"
docker exec "$NAME" fontego-server doctor --json >"$WORK/doctor.json" || true
jq -e .ok "$WORK/doctor.json" >/dev/null || { docker exec "$NAME" fontego-server doctor; fail "doctor"; }

step "the first run as it starts, without a terminal: FONTEGO_INIT_ADMIN, and the link in its log"
docker run -d --name "$NAME-start" -e FONTEGO_PUBLIC_URL="$URL" -e FONTEGO_INIT_ADMIN=admin@example.org \
  -e FONTEGO_INIT_WORKSPACE=notes -e FONTEGO_INIT_WORKSPACE_TEMPLATE=demo "$SERVER_IMAGE" >/dev/null
for _ in $(seq 120); do
  docker logs "$NAME-start" 2>&1 | grep -q "listening on" && break
  [[ $(docker inspect -f '{{.State.Running}}' "$NAME-start") == true ]] || { docker logs "$NAME-start"; fail "the server stopped"; }
  sleep 0.5
done
docker logs "$NAME-start" 2>&1 | grep -qE "$URL/#/link/[A-Za-z0-9_-]+" || { docker logs "$NAME-start"; fail "no link in the log"; }
docker logs "$NAME-start" 2>&1 | grep -q "Workspace notes created" || { docker logs "$NAME-start"; fail "no workspace"; }
docker rm -f -v "$NAME-start" >/dev/null

if [[ -n $CLI_IMAGE ]]; then
  # As the calling user, who owns the mounted folders and isn't the image's user, like a CI job. Each run is a new
  # container: the record of its copies lasts in /config, a folder of the host's here, or the copy cloned in one run
  # wouldn't sync in the next.
  fontego() {
    docker run --rm --network host --user "$(id -u):$(id -g)" -e FONTEGO_URL="$URL" -e FONTEGO_TOKEN="$TOKEN" \
      -v "$WORK/config:/config" -v "$WORK/copy:/work" "$CLI_IMAGE" "$@"
  }
  mkdir "$WORK/copy" "$WORK/config"

  step "$CLI_IMAGE clones the workspace"
  fontego clone notes notes >/dev/null
  [[ -f $WORK/copy/notes/AGENTS.md ]] || fail "the clone has no AGENTS.md"

  step "a change goes up and the server has it"
  echo "Written from the fontego image." >"$WORK/copy/notes/from-the-image.md"
  docker run --rm --network host --user "$(id -u):$(id -g)" -e FONTEGO_URL="$URL" -e FONTEGO_TOKEN="$TOKEN" \
    -v "$WORK/config:/config" -v "$WORK/copy:/work" -w /work/notes "$CLI_IMAGE" sync >/dev/null
  [[ $(fontego cat notes from-the-image.md) == "Written from the fontego image." ]] || fail "the change isn't on the server"
fi

step "done"
