#!/usr/bin/env bash
# The install, end to end, in Docker: from an empty volume to a workspace and a connected `fontego`, without
# questions, and checked. It builds the image from this checkout (compose.yaml with compose.build.yaml), starts it on a
# free port with a volume of its own, runs the first run (fontego-server init with a workspace from the demo template
# and a token), signs the CLI in with that token, clones the workspace, sends a change and reads it back from the
# server, and asks doctor; then backs it up into the /backups volume while it runs, restores that backup into an empty
# folder in a one-off container, and puts back only its database with the server stopped (restore --database). Then it
# takes everything down, the volumes too (KEEP=1 leaves it running). It prints how long each step took.
#
#   scripts/try-docker.sh            needs docker with compose, bun, and fontego-cli next to this repo
#   FRESH=1 scripts/try-docker.sh    builds without Docker's cache, as on a new server
#   PUBLISHED=1 scripts/try-docker.sh
#                                    the published image instead, as an install pulls it (compose.yaml alone;
#                                    FONTEGO_VERSION=0.1.0 for one version)
#   NO_TERMINAL=1 scripts/try-docker.sh
#                                    as a platform that installs apps in one click, with no terminal in the container:
#                                    the first run comes from FONTEGO_INIT_* as the server starts; the link to choose
#                                    the password is read from its log (a restart gives a new one, the old one stops),
#                                    the password is set at it as a browser would, and that browser session approves
#                                    the CLI's device code. Never `docker compose exec`, until doctor at the end
#
# Nothing here touches another install: its own compose project, port, volumes and CLI config, all thrown away.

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
# Without a terminal, the first run is in the variables compose.yaml passes in
if [[ ${NO_TERMINAL:-} == 1 ]]; then
  export FONTEGO_INIT_ADMIN=admin@example.org FONTEGO_INIT_WORKSPACE=notes FONTEGO_INIT_WORKSPACE_TEMPLATE=demo
else
  unset FONTEGO_INIT_ADMIN FONTEGO_INIT_WORKSPACE FONTEGO_INIT_WORKSPACE_TEMPLATE
fi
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

# The links to choose the password the server printed in its log, oldest first
links() { compose logs --no-color server | grep -oE "$URL/#/link/[A-Za-z0-9_-]+" || true; }
# Waits for the server to answer again after a restart (its health check, as compose up --wait does)
restarted() { compose restart server >/dev/null 2>&1 && compose up -d --wait --quiet-pull >/dev/null 2>&1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

if [[ ${NO_TERMINAL:-} == 1 ]]; then
  step "first run as the server started (FONTEGO_INIT_*): its log has the link to choose the password"
  FIRST=$(links | tail -1)
  [[ -n $FIRST ]] || { compose logs server; fail "no link in the server's log"; }
  [[ $(curl -fsS "$URL/v1/instance" | json d.firstAdmin) == waiting ]] || fail "the instance doesn't say it waits for its admin"

  step "a restart before the password prints a new link, and the old one stops working"
  restarted || fail "restart"
  LINK=$(links | tail -1)
  [[ -n $LINK && $LINK != "$FIRST" ]] || fail "no new link after the restart"
  [[ $(status "$URL/v1/links/${FIRST##*/}") == 404 ]] || fail "the first link still works"
  [[ $(status "$URL/v1/links/${LINK##*/}") == 200 ]] || fail "the new link doesn't work"

  step "the password is chosen at the link, as the browser does, which signs that browser in"
  JAR=$WORK/browser.cookies
  [[ $(status -c "$JAR" -X POST -H 'content-type: application/json' -d '{"password":"a long password to try it"}' "$URL/v1/links/${LINK##*/}") == 200 ]] ||
    fail "setting the password at the link"
  [[ -z $(curl -fsS "$URL/v1/instance" | json 'd.firstAdmin ?? ""') ]] || fail "the instance still says it waits for its admin"

  step "fontego signs in with a device code, which that browser session approves"
  fontego login "$URL" --device --json >"$WORK/login.json" 2>"$WORK/login.err" &
  LOGIN=$!
  for _ in $(seq 50); do grep -q user_code "$WORK/login.json" 2>/dev/null && break; sleep 0.2; done
  CODE=$(head -1 "$WORK/login.json" | json d.user_code) || { cat "$WORK/login.json"; fail "no device code"; }
  [[ $(status -b "$JAR" -X POST -H 'content-type: application/json' -H 'x-requested-with: fontego-web' -d '{"approve":true}' "$URL/v1/oauth/device/$CODE") == 200 ]] ||
    fail "approving the device code"
  wait "$LOGIN" || { cat "$WORK/login.json" "$WORK/login.err"; fail "fontego login"; }
  fontego clone notes "$WORK/notes" >/dev/null
  [[ -f $WORK/notes/AGENTS.md ]] || fail "the clone has no AGENTS.md"

  step "once the password is chosen, a start prints no link"
  BEFORE=$(links | wc -l)
  restarted || fail "restart"
  [[ $(links | wc -l) == "$BEFORE" ]] || fail "a link after the password was chosen"
  compose logs --no-color server | grep -q "First run: done" || fail "the log doesn't say the first run is done"
else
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
fi

step "a change goes up and the server has it"
echo "Written from the try-docker script." >"$WORK/notes/from-docker.md"
(cd "$WORK/notes" && fontego sync >/dev/null)
[[ $(fontego cat notes from-docker.md) == "Written from the try-docker script." ]] || fail "the change isn't on the server"
[[ ${NO_TERMINAL:-} == 1 || $(curl -fsS "$URL/v1/health" | json d.name) == "Try Fontego" ]] || fail "the visible name"

step "doctor: it works (what production still needs is listed), with the port inside the container not the machine's"
compose exec -T server fontego-server doctor --json >"$WORK/doctor.json" || true
[[ $(json d.ok <"$WORK/doctor.json") == true ]] || { compose exec -T server fontego-server doctor; fail "doctor"; }
[[ $(json 'd.checks.find((c) => c.check === "public URL").detail' <"$WORK/doctor.json") == *"Docker publishes the server there"* ]] ||
  fail "doctor didn't compare the public URL with FONTEGO_BIND"
# A public URL on another port of the machine than the one Docker publishes: doctor fails, and says which to change
compose exec -T -e FONTEGO_PUBLIC_URL=http://127.0.0.1:1 server fontego-server doctor --json >"$WORK/apart.json" || true
[[ $(json 'd.checks.find((c) => c.check === "public URL").hint' <"$WORK/apart.json") == *"FONTEGO_BIND=127.0.0.1:1,"* ]] ||
  { cat "$WORK/apart.json"; fail "doctor with a public URL Docker doesn't publish"; }
if [[ ${NO_TERMINAL:-} == 1 ]]; then
  [[ $(json 'd.checks.find((c) => c.check === "first run")?.status' <"$WORK/doctor.json") == ok ]] || fail "doctor doesn't say the first run is done"
fi
json 'd.checks.filter((c) => c.status !== "ok").map((c) => `        ${c.status}: ${c.check}: ${c.detail}`).join("\n")' <"$WORK/doctor.json"

step "a backup inside the container while it runs, into the /backups volume, stamped for doctor"
STAMP=(-e FONTEGO_BACKUP_STAMP=/backups/last-ok)
compose exec -T "${STAMP[@]}" server fontego-server backup /backups/first --stamp --json >"$WORK/backup.json" ||
  { cat "$WORK/backup.json"; fail "backup"; }
[[ $(json 'd.manifest.workspaces.map((w) => w.slug).join()' <"$WORK/backup.json") == notes ]] || fail "the backup has no notes"
compose exec -T "${STAMP[@]}" server fontego-server doctor --json >"$WORK/doctor-backup.json" || true
[[ $(json 'd.checks.find((c) => c.check === "backups").status' <"$WORK/doctor-backup.json") == ok ]] || fail "doctor doesn't see the backup"

step "restored into an empty data folder by a one-off container, as on another machine"
compose run --rm -T -e FONTEGO_DATA_DIR=/tmp/restored --entrypoint sh server \
  -c 'fontego-server restore /backups/first && fontego-server workspace list' >"$WORK/restored.txt" 2>&1 ||
  { cat "$WORK/restored.txt"; fail "restore into an empty folder"; }
grep -q '^notes' "$WORK/restored.txt" || { cat "$WORK/restored.txt"; fail "the restored data has no notes"; }

step "restore --database: refused while the server runs, and once a workspace moved; done when they match"
compose run --rm -T server restore /backups/first --database --json >"$WORK/running.json" 2>&1 && fail "restore --database with the server running"
grep -q server_running "$WORK/running.json" || { cat "$WORK/running.json"; fail "restore --database didn't see the server running"; }
echo "Written after the first backup." >"$WORK/notes/after-backup.md"
(cd "$WORK/notes" && fontego sync >/dev/null)
compose stop server >/dev/null 2>&1
compose run --rm -T server restore /backups/first --database --json >"$WORK/moved.json" 2>&1 && fail "restore --database over a moved workspace"
grep -q refs_changed "$WORK/moved.json" || { cat "$WORK/moved.json"; fail "restore --database didn't see the workspace move"; }
compose run --rm -T server backup /backups/second >"$WORK/second.txt" 2>&1 ||
  { cat "$WORK/second.txt"; fail "a backup with the server stopped"; }
compose run --rm -T server restore /backups/second --database >"$WORK/database.txt" 2>&1 ||
  { cat "$WORK/database.txt"; fail "restore --database"; }
compose up -d --wait --quiet-pull >/dev/null 2>&1 || fail "starting the server again"
[[ $(fontego cat notes after-backup.md) == "Written after the first backup." ]] || fail "the server lost a change after restore --database"

step "done: from an empty volume to a synced change, backed up and restored"
