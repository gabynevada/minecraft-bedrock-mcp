#!/usr/bin/env bash
# A fresh stack is owned by this run. Leave an existing test world running.
set -euo pipefail
cd "$(dirname "$0")/.."
world=.agents/skills/local-test-world/scripts/bds.sh
command -v ffmpeg >/dev/null || { echo "Install FFmpeg with libx264 to record a test." >&2; exit 1; }
running=$(docker compose -f docker-compose.bds-e2e.yml ps --services --status running)
if [[ -z "$running" ]]; then
  if [[ "${BDS_SPECTATOR:-0}" == 1 ]]; then
    echo "Start the spectator test world and join it before recording." >&2
    exit 1
  fi
  if [[ -n "$(docker compose -f docker-compose.bds-e2e.yml ps --all --quiet)" ]]; then
    echo "Stopped test containers exist. Start the disposable test stack before recording." >&2
    exit 1
  fi
  trap '"$world" down' EXIT
  TYPESAFE_API_KEY="" MCP_AGENT_MODE=manual "$world" up
elif ! grep -qx bridge <<<"$running" || ! grep -qx minecraft-bedrock <<<"$running"; then
  echo "The local test stack is only partially running." >&2
  exit 1
fi
bun tests/bds/embodied-intent.ts --record "$@"
