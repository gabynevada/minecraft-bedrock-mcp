#!/usr/bin/env bash
# Prepare a persistent, local MCP deployment. Never overwrite existing secrets.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${1:-}" != --accept-eula || $# != 1 ]]; then
  echo 'Read https://www.minecraft.net/eula, then run: bash scripts/setup.sh --accept-eula' >&2
  exit 2
fi
if [[ -e .env ]]; then
  echo '.env already exists; refusing to overwrite credentials or deployment settings.' >&2
  echo 'For upgrades, follow docs/deployment.md. For a separate install, use a fresh checkout.' >&2
  exit 1
fi
for tool in docker zip unzip openssl; do
  command -v "$tool" >/dev/null || { echo "Missing prerequisite: $tool" >&2; exit 1; }
done
docker compose version >/dev/null
[[ -f behavior-pack/scripts/main.js ]] || {
  echo "Compiled pack missing. Use a release bundle or run bun run pack:build first." >&2
  exit 1
}
bash scripts/assemble-world-pack.sh
# noclobber also protects against another setup process creating .env meanwhile.
(umask 077; set -o noclobber
  {
    echo '# Generated for compose.quickstart.yml. Keep this file private.'
    echo 'EULA=TRUE'
    printf 'MCP_BRIDGE_TOKEN='
    openssl rand -hex 32
    echo 'BDS_DATA_DIR=./.local/data'
    echo 'BDS_VERSION=LATEST'
    echo 'SERVER_NAME=Bedrock MCP Bridge'
    echo 'LEVEL_NAME=mcpworld'
    echo 'MCP_BIND_ADDRESS=127.0.0.1'
    echo 'MCP_PORT=8060'
  } > .env
)
echo 'Prepared .env and .local/mcp-pack.zip. Your token was not printed.'
echo 'Start: docker compose -f compose.quickstart.yml up -d --build'
echo 'Logs:  docker compose -f compose.quickstart.yml logs -f minecraft-bedrock bridge'
