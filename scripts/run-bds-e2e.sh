#!/usr/bin/env bash
# Tier 2 driver: assemble the itzg MC_PACK, bring up the real-BDS stack, run
# the selected profiles in tests/bds/suite-manifest.ts. Core runs in its small
# runner container; agent/recovery profiles run on the host for SDK and Docker
# access. Preserve evidence before teardown on success, failure or interruption.
#
#   bun run test:bds:full
set -euo pipefail

cd "$(dirname "$0")/.."

COMPOSE=(docker compose -f docker-compose.bds-e2e.yml)
TEMPLATE="tests/bds/world-template/mcpworld.mcworld"
STAGE=".bds-e2e"
ARTIFACTS="${BDS_ARTIFACT_DIR:-/tmp/mcp-bds-e2e-artifacts}"
PROFILES="${BDS_TEST_PROFILES:-core}"
mkdir -p "$ARTIFACTS"
# Resolve before passing to host fixtures, whose cwd is the checkout.
ARTIFACTS="$(cd "$ARTIFACTS" && pwd)"

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  # Containers and their writable layers still exist here, including when
  # compose up stopped them after an e2e failure.
  "${COMPOSE[@]}" logs --no-color > "$ARTIFACTS/stack.log" 2>&1 || true
  "${COMPOSE[@]}" ps -a --format json > "$ARTIFACTS/containers.json" 2>&1 || true
  if [[ "$PROFILES" == core ]]; then
    "${COMPOSE[@]}" cp e2e:/tmp/mcp-bds-artifacts/. "$ARTIFACTS/" 2>/dev/null || true
  fi
  echo "BDS artifacts: $ARTIFACTS"
  echo "── tearing down stack ──"
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$STAGE"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "$PROFILES" != core ]]; then
  # Recovery fixtures deliberately restart containers, so do not use
  # --abort-on-container-exit or put the runner inside the stack.
  export MCP_BRIDGE_TOKEN="${MCP_BRIDGE_TOKEN:-e2e-token}"
  export MCP_URL="${MCP_URL:-http://localhost:8060}"
  export BDS_ARTIFACT_DIR="$ARTIFACTS"
  export BDS_SUITE_REPORT="$ARTIFACTS/suites.json"
  .agents/skills/local-test-world/scripts/bds.sh up --scene
  bun tests/bds/run-suites.ts
  exit 0
fi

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

echo "── building + starting real-BDS e2e stack ──"
CODE=0
"${COMPOSE[@]}" up --build --abort-on-container-exit --exit-code-from e2e || CODE=$?

if [[ $CODE -ne 0 ]]; then
  echo "── e2e FAILED (exit $CODE) — recent logs ──"
  "${COMPOSE[@]}" logs --tail=80 minecraft-bedrock bridge bot e2e 2>/dev/null || true
fi

exit $CODE
