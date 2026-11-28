#!/usr/bin/env bash
# The install, end to end, in Docker: from an empty volume to a workspace and a connected `fontego`, without
# questions, and checked. It builds the image from this checkout (compose.yaml with compose.build.yaml), starts it on a
# free port with a volume of its own, runs the first run (fontego-server init with a workspace from the demo template
# and a token), signs the CLI in with that token, clones the workspace, sends a change and reads it back from the
# server, and asks doctor. Then it takes everything down, the volume too (KEEP=1 leaves it running). It prints how long
# each step took.
#
#   scripts/try-docker.sh            needs docker with compose, bun, and fontego-cli next to this repo
#   FRESH=1 scripts/try-docker.sh    builds without Docker's cache, as on a new server
#   PUBLISHED=1 scripts/try-docker.sh
#                                    the published image instead, as an install pulls it (compose.yaml alone;
#                                    FONTEGO_VERSION=0.1.0 for one version)
#
# Nothing here touches another install: its own compose project, port, volume and CLI config, all thrown away.

set -euo pipefail

APP=$(cd "$(dirname "$0")/.." && pwd)
CLI_DIR=${FONTEGO_CLI_DIR:-$APP/../fontego-cli}
BUN=${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}
PROJECT=fontego-try-$$
WORK=$(mktemp -d "${TMPDIR:-/tmp}/fontego-try-XXXXXX")
PORT=$("$BUN" -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true)')
URL="http://127.0.0.1:$PORT"

# As the install guide has it: the machine's port in FONTEGO_BIND and the public URL, while inside the container the
# server keeps its 8740 (FONTEGO_PORT stays out, so doctor has to tell the two apart).
export FONTEGO_BIND=127.0.0.1:$PORT FONTEGO_PUBLIC_URL=$URL
unset FONTEGO_PORT
if [[ ${PUBLISHED:-} == 1 ]]; then
  FILES=(-f "$APP/compose.yaml")
  # The image an install pulls, removed at the end only if this run pulled it
  IMAGE=$(docker compose "${FILES[@]}" -p "$PROJECT" config --images)
  docker image inspect "$IMAGE" >/dev/null 2>&1 && REMOVE= || REMOVE=$IMAGE
else
  FILES=(-f "$APP/compose.yaml" -f "$APP/compose.build.yaml")
  # The image this run builds, by its exact name (compose.build.yaml names it after the project): no other is touched
  REMOVE=fontego-server:$PROJECT
fi
compose() { docker compose "${FILES[@]}" -p "$PROJECT" "$@"; }
fontego() {
  XDG_CONFIG_HOME=$WORK/config XDG_CACHE_HOME=$WORK/cache FONTEGO_CREDENTIAL_STORE=file FONTEGO_BROWSER=none \
    FONTEGO_URL= FONTEGO_TOKEN= FONTEGO_INSTANCE= "$BUN" "$CLI_DIR/cli/src/main.ts" "$@"
}
json() { "$BUN" -e "const d = JSON.parse(await Bun.stdin.text()); console.log($1)"; }

cleanup() {
  local code=$?
  if [[ ${KEEP:-} == 1 ]]; then
    echo "Left running: $URL (compose project $PROJECT; take it down with: docker compose -p $PROJECT down -v)"
  else
    compose down -v --remove-orphans >/dev/null 2>&1 || true
    [[ -z $REMOVE ]] || docker image rm "$REMOVE" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
  exit $code
}
trap cleanup EXIT

start=$(date +%s)
step() { printf '%4ss  %s\n' "$(($(date +%s) - start))" "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }

if [[ ${PUBLISHED:-} == 1 ]]; then
  step "pull $IMAGE and start it on $URL, with an empty volume"
  compose up -d --pull always --wait --quiet-pull >"$WORK/up.log" 2>&1 || { cat "$WORK/up.log"; fail "docker compose up"; }
else
  if [[ ${FRESH:-} == 1 ]]; then
    step "build the image without Docker's cache"
    compose build --no-cache --pull >"$WORK/build.log" 2>&1 || { cat "$WORK/build.log"; fail "docker compose build"; }
  fi
  step "build the image and start it on $URL, with an empty volume"
  compose up -d --build --wait --quiet-pull >"$WORK/up.log" 2>&1 || { cat "$WORK/up.log"; fail "docker compose up"; }
fi

step "first run, without questions: the admin, the name, a workspace from the demo template, a token"
compose exec -T server fontego-server init admin@example.org --admin-name Admin --display-name "Try Fontego" \
  --workspace notes --template demo --token --json >"$WORK/init.json" || { cat "$WORK/init.json"; fail "init"; }
TOKEN=$(json d.token <"$WORK/init.json")
[[ $TOKEN == fontego_* ]] || fail "init gave no token"
[[ $(json d.workspace.imported.files <"$WORK/init.json") -gt 0 ]] || fail "the workspace came in empty"

step "running it again changes nothing"
compose exec -T server fontego-server init admin@example.org --workspace notes --template demo --json >"$WORK/again.json"
[[ $(json d.admin.created <"$WORK/again.json") == false && $(json d.workspace.created <"$WORK/again.json") == false ]] || fail "init again"

step "fontego signs in with the token and clones the workspace"
fontego login "$URL" --token "$TOKEN" >/dev/null
fontego clone notes "$WORK/notes" >/dev/null
[[ -f $WORK/notes/AGENTS.md ]] || fail "the clone has no AGENTS.md"

step "a change goes up and the server has it"
echo "Written from the try-docker script." >"$WORK/notes/from-docker.md"
(cd "$WORK/notes" && fontego sync >/dev/null)
[[ $(fontego cat notes from-docker.md) == "Written from the try-docker script." ]] || fail "the change isn't on the server"
[[ $(curl -fsS "$URL/v1/health" | json d.name) == "Try Fontego" ]] || fail "the visible name"

step "doctor: it works (what production still needs is listed), with the port inside the container not the machine's"
compose exec -T server fontego-server doctor --json >"$WORK/doctor.json" || true
[[ $(json d.ok <"$WORK/doctor.json") == true ]] || { compose exec -T server fontego-server doctor; fail "doctor"; }
[[ $(json 'd.checks.find((c) => c.check === "public URL").detail' <"$WORK/doctor.json") == *"Docker publishes the server there"* ]] ||
  fail "doctor didn't compare the public URL with FONTEGO_BIND"
# A public URL on another port of the machine than the one Docker publishes: doctor fails, and says which to change
compose exec -T -e FONTEGO_PUBLIC_URL=http://127.0.0.1:1 server fontego-server doctor --json >"$WORK/apart.json" || true
[[ $(json 'd.checks.find((c) => c.check === "public URL").hint' <"$WORK/apart.json") == *"FONTEGO_BIND=127.0.0.1:1,"* ]] ||
  { cat "$WORK/apart.json"; fail "doctor with a public URL Docker doesn't publish"; }
json 'd.checks.filter((c) => c.status !== "ok").map((c) => `        ${c.status}: ${c.check}: ${c.detail}`).join("\n")' <"$WORK/doctor.json"

step "done: from an empty volume to a synced change"
