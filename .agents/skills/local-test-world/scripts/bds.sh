#!/usr/bin/env bash
# Local real-Bedrock test world: docker-compose.bds-e2e.yml minus the bot.
#
#   bds.sh up [--scene]     compile + assemble the pack, start BDS + bridge, wait
#   bds.sh pack [--scene]   recompile behavior-pack/ into a RUNNING stack (restarts BDS)
#   bds.sh bridge           rebuild the MCP server container after src/ changes
#   bds.sh reset [--scene]  restart BDS, which re-imports a clean world
#   bds.sh scene            build the standard test scene
#   bds.sh status           container state + whether the pack answers
#   bds.sh logs [service]   follow logs (minecraft-bedrock, bridge)
#   bds.sh down             stop everything and delete the world volume
#
# TERRAIN=1 with up/pack/reset stages normal terrain from the template's fixed
# seed instead of the flat layers (for biome tests; do not use --scene).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE/../../../.."

C=(docker compose -f docker-compose.bds-e2e.yml)
if [[ "${BDS_SPECTATOR:-0}" == 1 ]]; then C+=(-f tests/bds/spectator.compose.yml); fi
STAGE=.bds-e2e
TEMPLATE=tests/bds/world-template/mcpworld.mcworld
WAIT_SECS="${WAIT_SECS:-600}"
# Same variable and default as the compose file, so call.ts and the bridge agree.
export MCP_BRIDGE_TOKEN="${MCP_BRIDGE_TOKEN:-e2e-token}"

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
running() { "${C[@]}" ps --status running --services 2>/dev/null | grep -qx "$1"; }
ping_pack() {
  # Exercise the live pack without depending on loaded chunks or a player.
  bun "$HERE/call.ts" persistent_data '{"op":"list_keys","scope":"world"}' \
    --quiet --timeout 10 >/dev/null 2>&1
}
pack_uuid() {
  bun -e 'console.log(require("./behavior-pack/manifest.json").header.uuid)'
}

# MC_PACK zip = world files at the root + data/<behavior pack>. itzg installs
# data/ into behavior_packs/<uuid> and writes world_behavior_packs.json.
assemble() {
  [[ -f "$TEMPLATE" ]] || { echo "missing $TEMPLATE" >&2; exit 2; }
  rm -rf "$STAGE"
  mkdir -p "$STAGE/stage/data/scripts"
  unzip -q -o "$TEMPLATE" -d "$STAGE/stage"
  rm -f "$STAGE/stage/world_behavior_packs.json"
  if [[ "${TERRAIN:-0}" == 1 ]]; then
    bun "$HERE/terrain.ts" "$STAGE/stage/level.dat"
    rm -f "$STAGE/stage/level.dat_old"
  fi
  cp behavior-pack/manifest.json behavior-pack/permissions.json "$STAGE/stage/data/"
  cp -a behavior-pack/scripts/. "$STAGE/stage/data/scripts/"
  (cd "$STAGE/stage" && zip -r -q -X ../mcp-pack.zip .)
}

# wait_ready <since> <need-bds-start>: poll until the pack answers a real tool
# call. Fails fast on startup errors seen before instead of hanging.
wait_ready() {
  local since="$1" need_start="$2" t0=$SECONDS log
  echo "waiting for the pack (up to ${WAIT_SECS}s)…"
  while ((SECONDS - t0 < WAIT_SECS)); do
    if ! running minecraft-bedrock; then
      echo "minecraft-bedrock is not running:" >&2
      "${C[@]}" logs --tail=20 minecraft-bedrock >&2
      return 1
    fi
    log="$("${C[@]}" logs --since "$since" minecraft-bedrock 2>&1 || true)"
    if grep -qiE 'not allowed|segmentation fault|crash' <<<"$log"; then
      echo "BDS failed to start:" >&2
      tail -15 <<<"$log" >&2
      return 1
    fi
    if [[ "$need_start" == 0 ]] || grep -q 'Server started' <<<"$log"; then
      if ping_pack; then
        echo "pack ready after $((SECONDS - t0))s"
        return 0
      fi
    fi
    sleep 3
  done
  echo "TIMEOUT after ${WAIT_SECS}s. Recent BDS script/error lines:" >&2
  "${C[@]}" logs --since "$since" minecraft-bedrock 2>&1 |
    grep -iE 'script|error|warn|pack' | tail -15 >&2 || true
  "${C[@]}" logs --tail=5 bridge >&2 || true
  return 1
}

# BDS keeps the installed copy of a same-version pack, so confirm it matches.
check_pack() {
  local uuid theirs mine
  uuid="$(pack_uuid)"
  theirs="$("${C[@]}" exec -T minecraft-bedrock cat "/data/behavior_packs/$uuid/scripts/main.js" | shasum | cut -c1-12)"
  mine="$(shasum <behavior-pack/scripts/main.js | cut -c1-12)"
  if [[ "$theirs" == "$mine" ]]; then
    echo "installed pack matches behavior-pack/scripts/main.js ($mine)"
  else
    echo "WARNING: installed pack ($theirs) differs from local main.js ($mine); run bds.sh pack" >&2
    return 1
  fi
}

restart_bds() {
  local since
  since="$(now)"
  "${C[@]}" restart minecraft-bedrock >/dev/null
  wait_ready "$since" 1
}

scene() { bun "$HERE/scene.ts"; }

# behavior-pack/src -> behavior-pack/scripts/main.js (committed; CI checks it).
compile_pack() {
  (cd behavior-pack && { [[ -d node_modules ]] || bun install --frozen-lockfile; } && bun run build)
}

cmd="${1:-}"
shift || true
want_scene=0
[[ "${1:-}" == "--scene" ]] && want_scene=1

case "$cmd" in
  up)
    if lsof -iTCP:8060 -sTCP:LISTEN >/dev/null 2>&1 && ! running bridge; then
      echo "port 8060 is taken by something else (your real bridge? docker compose down it first)" >&2
      exit 2
    fi
    need_start=1
    running minecraft-bedrock && need_start=0
    since="$(now)"
    compile_pack
    assemble
    "${C[@]}" up -d --build minecraft-bedrock bridge
    wait_ready "$since" "$need_start"
    check_pack || true
    ;;
  pack)
    running minecraft-bedrock || { echo "stack not up: run bds.sh up" >&2; exit 2; }
    compile_pack
    assemble
    "${C[@]}" exec -T minecraft-bedrock rm -rf "/data/behavior_packs/$(pack_uuid)"
    restart_bds
    check_pack
    ;;
  bridge)
    since="$(now)"
    "${C[@]}" up -d --build bridge
    wait_ready "$since" 0
    ;;
  reset)
    restart_bds
    ;;
  scene)
    scene
    exit
    ;;
  status)
    "${C[@]}" ps --format '{{.Service}}: {{.Status}}'
    if ping_pack; then echo "pack: answering"; else echo "pack: NOT answering"; fi
    exit
    ;;
  logs)
    exec "${C[@]}" logs -f --tail=50 "$@"
    ;;
  down)
    "${C[@]}" down -v --remove-orphans
    rm -rf "$STAGE"
    exit
    ;;
  *)
    sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac

if [[ "$want_scene" == 1 ]]; then scene; fi
