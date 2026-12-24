#!/usr/bin/env bash
# Drive bridges on this Mac against one disposable Bedrock server in Docker.
#
#   parity/real.sh SCRIPT.ts NAME=EXECUTABLE [NAME=EXECUTABLE ...]
#
# Each bridge serves the same world in turn. SCRIPT gets the MCP URL, the token and the
# bridge's name, and PARITY_DIR, a folder that all of its runs share. Port 8059 must be free: the behavior pack always calls bridge:8059.
set -euo pipefail
root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
script="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
shift
# One run at a time, across checkouts. Never stop another run: wait for up to six minutes.
lock="/tmp/blood-parity.lock"
busy() {
  lsof -nP -iTCP:8059 -sTCP:LISTEN >/dev/null || [[ -n "$(docker ps -aq --filter name=blood-parity)" ]]
}
for ((i = 0; ; i++)); do
  if [[ -f "$lock/pid" ]] && ! kill -0 "$(cat "$lock/pid")" 2>/dev/null; then rm -rf "$lock"; fi
  if ! busy && mkdir "$lock" 2>/dev/null; then
    echo $$ >"$lock/pid"
    break
  fi
  ((i < 120)) || { echo "Another run holds port 8059." >&2; exit 1; }
  sleep 3
done
work="$(mktemp -d)"
compose=(docker compose -p "blood-parity-$$" --project-directory "$work"
  -f "$root/docker-compose.bds-e2e.yml" -f "$work/host.yml")
bridge=""
cleanup() {
  status=$?
  [[ -z "$bridge" ]] || kill "$bridge" 2>/dev/null || true
  "${compose[@]}" logs --no-color minecraft-bedrock >"${TMPDIR:-/tmp}/blood-parity-bds.log" 2>&1 || true
  "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work" "$lock"
  exit "$status"
}
trap cleanup EXIT
printf 'services:\n  minecraft-bedrock:\n    extra_hosts: ["bridge:host-gateway"]\n' >"$work/host.yml"
mkdir -p "$work/.bds-e2e" "$work/tests/bds" "$work/shared"
export PARITY_DIR="$work/shared"
cp "$root/tests/bds/bds-permissions.json" "$work/tests/bds/"
bash "$root/scripts/assemble-world-pack.sh" "$work/.bds-e2e/mcp-pack.zip" >/dev/null
"${compose[@]}" up -d minecraft-bedrock >"$work/up.log" 2>&1 || { cat "$work/up.log" >&2; exit 1; }
for entry in "$@"; do
  name="${entry%%=*}"
  MCP_BRIDGE_TOKEN=parity-token "${entry#*=}" --port=8059 --mcp-port=28560 >"$work/$name.log" 2>&1 &
  bridge=$!
  for ((i = 0; ; i++)); do
    curl -fs -m 1 http://127.0.0.1:8059/api/status 2>/dev/null | grep -q '"connected":true' && break
    kill -0 "$bridge" 2>/dev/null && ((i < 120)) || { cat "$work/$name.log" >&2; exit 1; }
    sleep 1
  done
  echo "== $name"
  bun "$script" http://127.0.0.1:28560/mcp parity-token "$name"
  ps -o rss= -p "$bridge" | awk '{printf "bridge memory: %d MB\n", $1 / 1024}'
  kill "$bridge"
  wait "$bridge" || echo "bridge exited with $?"
  bridge=""
done
