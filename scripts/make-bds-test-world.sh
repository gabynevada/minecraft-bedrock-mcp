#!/usr/bin/env bash
# Produce the committed Tier 2 world template (ONE-TIME, rarely re-run).
#
# The behavior pack needs the world's "Beta APIs" experiment ON. itzg cannot
# toggle that on a fresh world, so this script:
#   1. spins a throwaway itzg BDS to GENERATE a minimal flat world,
#   2. injects experiments.gametest=1 into level.dat (scripts/inject-experiments.ts),
#   3. packages it to tests/bds/world-template/mcpworld.mcworld   (commit this).
#
# Pack activation is NOT baked here — run-bds-e2e.sh assembles an itzg MC_PACK
# (world + data/<pack>) and itzg generates world_behavior_packs.json itself.
#
# Everything after committing the artifact is hands-off (local + CI).
#
#   scripts/make-bds-test-world.sh                # generate (default)
#   scripts/make-bds-test-world.sh --from <dir>   # package an existing world
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$ROOT/tests/bds/world-template"
OUT="$OUT_DIR/mcpworld.mcworld"
# LATEST: Mojang only serves the current build via itzg's URL — every
# older pin 404s. The generated level.dat is version-portable enough for
# our purposes (we only inject the experiment flag).
BDS_VERSION="${BDS_VERSION:-LATEST}"
MAX_MB="${MAX_TEMPLATE_MB:-25}"
mkdir -p "$OUT_DIR"

package_world() {
  local world_dir="$1"
  [[ -f "$world_dir/level.dat" ]] || {
    echo "error: $world_dir has no level.dat" >&2
    exit 2
  }

  # Pack activation is handled by itzg's MC_PACK at run time, not baked here.
  [[ -f "$world_dir/levelname.txt" ]] || echo "mcpworld" > "$world_dir/levelname.txt"

  # Enable the Beta APIs (Script) experiment.
  bun "$ROOT/scripts/inject-experiments.ts" "$world_dir/level.dat"

  rm -f "$OUT"
  ( cd "$world_dir" && zip -r -q -X "$OUT" . -x '*/.DS_Store' )

  local bytes size
  bytes=$(wc -c < "$OUT" | tr -d ' ')
  size=$(du -h "$OUT" | cut -f1)
  echo "Wrote $OUT ($size)"
  if (( bytes > MAX_MB * 1024 * 1024 )); then
    echo "ERROR: template is ${size} (> ${MAX_MB}MB). Refusing — use a fresh" >&2
    echo "       flat/unexplored world, not a played one." >&2
    rm -f "$OUT"
    exit 1
  fi
  echo "Commit it:  git add -f tests/bds/world-template/mcpworld.mcworld"
}

if [[ "${1:-}" == "--from" ]]; then
  package_world "${2:?usage: --from <world-dir>}"
  exit 0
fi

# ── Generate a fresh minimal world via a throwaway itzg BDS ─────────────────
command -v docker >/dev/null || { echo "docker is required" >&2; exit 2; }
TMP="$(mktemp -d)"
CT="mcp-worldgen-$$"
cleanup() {
  docker rm -f "$CT" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT INT TERM

echo "── generating flat world with BDS $BDS_VERSION (amd64; may be slow) ──"
docker run -d --name "$CT" --platform linux/amd64 \
  -e EULA=TRUE -e VERSION="$BDS_VERSION" \
  -e LEVEL_NAME=mcpworld -e LEVEL_TYPE=FLAT \
  -e GAMEMODE=creative -e DIFFICULTY=peaceful -e ONLINE_MODE=false \
  -v "$TMP":/data \
  itzg/minecraft-bedrock-server >/dev/null

LD="$TMP/worlds/mcpworld/level.dat"
echo -n "  waiting for level.dat"
for i in $(seq 1 300); do
  if [[ -f "$LD" ]]; then
    s1=$(wc -c < "$LD" 2>/dev/null || echo 0)
    sleep 4
    s2=$(wc -c < "$LD" 2>/dev/null || echo 0)
    # stable size + db dir present → world is written
    if [[ "$s1" == "$s2" && "$s1" -gt 0 && -d "$TMP/worlds/mcpworld/db" ]]; then
      echo " ready"
      break
    fi
  fi
  echo -n "."
  sleep 2
  if [[ $i == 300 ]]; then
    echo
    echo "ERROR: BDS did not produce a world in time." >&2
    docker logs --tail 40 "$CT" 2>&1 | sed 's/^/  bds| /' >&2 || true
    exit 1
  fi
done

echo "── stopping BDS (flush save) ──"
docker stop -t 30 "$CT" >/dev/null

package_world "$TMP/worlds/mcpworld"
echo "Done. The automated stack (docker-compose.bds-e2e.yml) is now hands-off."
