#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  tools/vmware-update.sh [user@VM_IP]

Fast update path for an existing VMware Bedrock VM. This syncs repo changes,
refreshes the VM .env from local .env, rebuilds/restarts the MCP bridge, and
optionally restarts BDS so behavior-pack changes are loaded.

Target: the first argument, or VM_TARGET from the environment or .env.

Environment overrides:
  REMOTE_ROOT=minecraft-bedrock-mcp   Repo path under the remote user's home.
  REMOTE_DATA=minecraft-bedrock/data  BDS data path under the remote user's home.
  SSH_KEY=~/.ssh/id_ed25519          Private SSH key (default: ssh agent/config).
  RESTART_BDS=0                      Recreate BDS after sync. Set to 1 for pack or image changes.
  NO_CACHE=0                         Rebuild the bridge without Docker cache.

For first-time VM setup or world-data migration, use tools/vmware-deploy.sh.
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

if [[ $# -gt 1 ]]; then
  usage
  exit 2
fi

SSH_TARGET="${1:-${VM_TARGET:-}}"
REMOTE_ROOT="${REMOTE_ROOT:-minecraft-bedrock-mcp}"
REMOTE_DATA="${REMOTE_DATA:-minecraft-bedrock/data}"
SSH_KEY="${SSH_KEY:-}"
RESTART_BDS="${RESTART_BDS:-0}"
NO_CACHE="${NO_CACHE:-0}"
SSH_OPTS=(-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null)

if [[ -f "$SSH_KEY" ]]; then
  SSH_OPTS+=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$REPO_ROOT/.env"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing $ENV_FILE. Create it before updating the VM." >&2
  exit 1
fi

get_env() {
  local key="$1"
  awk -F= -v key="$key" '
    $0 !~ /^[[:space:]]*#/ && $1 == key {
      sub(/^[^=]*=/, "")
      print
      exit
    }
  ' "$ENV_FILE"
}

SSH_TARGET="${SSH_TARGET:-$(get_env VM_TARGET)}"
if [[ -z "$SSH_TARGET" ]]; then
  usage
  exit 2
fi

MCP_BRIDGE_TOKEN="$(get_env MCP_BRIDGE_TOKEN)"
SERVER_NAME="$(get_env SERVER_NAME)"
SERVER_NAME="${SERVER_NAME:-Bedrock MCP Bridge}"
LEVEL_NAME="$(get_env LEVEL_NAME)"
LEVEL_NAME="${LEVEL_NAME:-mcpworld}"
# The world's directory name, without the quotes .env allows around a value.
WORLD_NAME="$LEVEL_NAME"
case "$WORLD_NAME" in
  \"*\"|\'*\') WORLD_NAME="${WORLD_NAME:1:${#WORLD_NAME}-2}" ;;
esac
MCP_PORT="$(get_env MCP_PORT)"
MCP_PORT="${MCP_PORT:-8060}"
MCP_ALLOWED_HOSTS="$(get_env MCP_ALLOWED_HOSTS)"
if [[ -z "$MCP_ALLOWED_HOSTS" ]]; then
  if [[ "${SSH_TARGET#*@}" =~ ^([0-9]+\.[0-9]+\.[0-9]+)\.[0-9]+$ ]]; then
    MCP_ALLOWED_HOSTS="${BASH_REMATCH[1]}.*"
  else
    MCP_ALLOWED_HOSTS="${SSH_TARGET#*@}"
  fi
fi
MCP_ALLOWED_ORIGINS="$(get_env MCP_ALLOWED_ORIGINS)"
MCP_CONTROLLER_IDLE_MS="$(get_env MCP_CONTROLLER_IDLE_MS)"
MCP_MAX_CONTROLLERS="$(get_env MCP_MAX_CONTROLLERS)"
MCP_MAX_IN_FLIGHT="$(get_env MCP_MAX_IN_FLIGHT)"
MCP_SSE_KEEP_ALIVE_MS="$(get_env MCP_SSE_KEEP_ALIVE_MS)"
MCP_AGENT_MODE="$(get_env MCP_AGENT_MODE)"
MCP_AGENT_SPAWN="$(get_env MCP_AGENT_SPAWN)"
MCP_AGENT_PROFILES="$(get_env MCP_AGENT_PROFILES)"
MCP_AGENT_CREDENTIALS="$(get_env MCP_AGENT_CREDENTIALS)"
MCP_PLAYER_CREDENTIALS="$(get_env MCP_PLAYER_CREDENTIALS)"
TYPESAFE_API_KEY="$(get_env TYPESAFE_API_KEY)"
TYPESAFE_MODEL="$(get_env TYPESAFE_MODEL)"
[[ -n "$MCP_AGENT_SPAWN" ]] || MCP_AGENT_SPAWN='{"x":0,"y":64,"z":0}'
[[ -n "$MCP_AGENT_PROFILES" ]] || MCP_AGENT_PROFILES='{}'
[[ -n "$MCP_AGENT_CREDENTIALS" ]] || MCP_AGENT_CREDENTIALS='{}'
[[ -n "$MCP_PLAYER_CREDENTIALS" ]] || MCP_PLAYER_CREDENTIALS='{}'

if [[ -z "$MCP_BRIDGE_TOKEN" ]]; then
  echo "MCP_BRIDGE_TOKEN is missing from .env." >&2
  exit 1
fi

case "$REMOTE_ROOT" in
  ""|"/"|".") echo "Refusing unsafe REMOTE_ROOT=$REMOTE_ROOT" >&2; exit 1 ;;
esac

case "$REMOTE_DATA" in
  ""|"/"|".") echo "Refusing unsafe REMOTE_DATA=$REMOTE_DATA" >&2; exit 1 ;;
esac

echo "Checking SSH access to $SSH_TARGET..."
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "true"
REMOTE_HOME="$(ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'printf %s "$HOME"')"

# BDS would create a new, empty world instead of using the existing one.
WORLDS="$(ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "ls '$REMOTE_DATA/worlds' 2>/dev/null || true")"
if [[ -n "$WORLDS" ]] && ! grep -Fxq -- "$WORLD_NAME" <<<"$WORLDS"; then
  echo "The VM has no world named '$WORLD_NAME'. Set LEVEL_NAME in .env to one of:" >&2
  echo "$WORLDS" >&2
  exit 1
fi

echo "Syncing repo changes to $SSH_TARGET:$REMOTE_ROOT..."
rsync -az --delete \
  -e "ssh ${SSH_OPTS[*]}" \
  --exclude .local \
  --exclude .git \
  --exclude .env \
  --exclude node_modules \
  --exclude dist \
  --exclude coverage \
  "$REPO_ROOT"/ "$SSH_TARGET:$REMOTE_ROOT"/

echo "Writing VM .env..."
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "cat > '$REMOTE_ROOT/.env'" <<EOF
BDS_DATA_DIR=$REMOTE_HOME/$REMOTE_DATA
SERVER_NAME=$SERVER_NAME
LEVEL_NAME=$LEVEL_NAME
MCP_BRIDGE_TOKEN=$MCP_BRIDGE_TOKEN
MCP_PORT=$MCP_PORT
MCP_ALLOWED_HOSTS=$MCP_ALLOWED_HOSTS
MCP_ALLOWED_ORIGINS=$MCP_ALLOWED_ORIGINS
MCP_CONTROLLER_IDLE_MS=${MCP_CONTROLLER_IDLE_MS:-60000}
MCP_MAX_CONTROLLERS=${MCP_MAX_CONTROLLERS:-32}
MCP_MAX_IN_FLIGHT=${MCP_MAX_IN_FLIGHT:-128}
MCP_SSE_KEEP_ALIVE_MS=${MCP_SSE_KEEP_ALIVE_MS:-15000}
MCP_AGENT_MODE=${MCP_AGENT_MODE:-off}
MCP_AGENT_SPAWN=$MCP_AGENT_SPAWN
MCP_AGENT_PROFILES=$MCP_AGENT_PROFILES
MCP_AGENT_CREDENTIALS=$MCP_AGENT_CREDENTIALS
MCP_PLAYER_CREDENTIALS=$MCP_PLAYER_CREDENTIALS
TYPESAFE_API_KEY=$TYPESAFE_API_KEY
TYPESAFE_MODEL=$TYPESAFE_MODEL
EOF

echo "Rebuilding and restarting MCP bridge..."
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "set -e
  cd '$REMOTE_ROOT'
  docker_cmd='docker'
  if ! docker info >/dev/null 2>&1; then docker_cmd='sudo docker'; fi
  if [ '$NO_CACHE' = '1' ]; then
    \$docker_cmd compose -f docker-compose.vmware.yml build --no-cache bridge
  else
    \$docker_cmd compose -f docker-compose.vmware.yml build bridge
  fi
  \$docker_cmd compose -f docker-compose.vmware.yml up -d --wait --wait-timeout 90 bridge
  if [ '$RESTART_BDS' = '1' ]; then
    \$docker_cmd compose -f docker-compose.vmware.yml up -d --force-recreate --wait --wait-timeout 240 minecraft-bedrock
  else
    \$docker_cmd compose -f docker-compose.vmware.yml exec -T minecraft-bedrock mc-monitor status-bedrock --protocol nethernet --host 127.0.0.1 --port 19132
  fi
  \$docker_cmd compose -f docker-compose.vmware.yml ps
"

echo
echo "Done. MCP bridge updated at http://${SSH_TARGET#*@}:$MCP_PORT/mcp"
if [[ "$RESTART_BDS" != "1" ]]; then
  echo "BDS was not restarted. Use RESTART_BDS=1 tools/vmware-update.sh for pack or image changes."
fi
