#!/usr/bin/env bash
# Tier 2 driver: assemble the itzg MC_PACK, bring up the real-BDS stack, run
# tests/bds/e2e.ts, the standard scene, then tests/bds/scan-v2.ts (registered in
# docker/bds-e2e/Dockerfile), and make the e2e container's exit code THIS script's exit
# code. Always tears the stack down (and removes the staging dir) so repeated
# runs start clean.
#
#   bun run test:bds:full
set -uo pipefail

cd "$(dirname "$0")/.."

COMPOSE="docker compose -f docker-compose.bds-e2e.yml"
TEMPLATE="tests/bds/world-template/mcpworld.mcworld"
STAGE=".bds-e2e"

if [[ ! -f "$TEMPLATE" ]]; then
  cat >&2 <<EOF
ERROR: $TEMPLATE is missing. Generate it once:
  scripts/make-bds-test-world.sh
  git add -f $TEMPLATE
See docs/INTEGRATION-TESTING.md.
EOF
  exit 2
fi

# ── Assemble MC_PACK: <world files> + data/<behavior pack> in one zip ────────
# itzg detects data/manifest.json, relocates it to behavior_packs/<uuid>,
# generates world_behavior_packs.json (BDS activation), and installs the
# world. Built fresh so it always tracks the live behavior-pack/.
rm -rf "$STAGE"
mkdir -p "$STAGE/stage"
unzip -q -o "$TEMPLATE" -d "$STAGE/stage"
# A stale baked activation file would just be overwritten by itzg; drop it.
rm -f "$STAGE/stage/world_behavior_packs.json"
mkdir -p "$STAGE/stage/data/scripts"
cp behavior-pack/manifest.json "$STAGE/stage/data/manifest.json"
cp behavior-pack/permissions.json "$STAGE/stage/data/permissions.json"
cp -a behavior-pack/scripts/. "$STAGE/stage/data/scripts/"
( cd "$STAGE/stage" && zip -r -q -X ../mcp-pack.zip . )
echo "assembled $STAGE/mcp-pack.zip ($(wc -c < "$STAGE/mcp-pack.zip" | tr -d ' ')B)"

cleanup() {
  echo "── tearing down stack ──"
  $COMPOSE down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$STAGE"
}
trap cleanup EXIT INT TERM

echo "── building + starting real-BDS e2e stack ──"
$COMPOSE up --build --abort-on-container-exit --exit-code-from e2e
CODE=$?

if [[ $CODE -ne 0 ]]; then
  echo "── e2e FAILED (exit $CODE) — recent logs ──"
  $COMPOSE logs --tail=80 minecraft-bedrock bridge bot e2e 2>/dev/null || true
fi

exit $CODE
