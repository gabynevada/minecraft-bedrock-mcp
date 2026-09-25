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
  RESTART_BDS=0                      Restart BDS after sync. Set to 1 for behavior-pack changes.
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
MCP_PORT="$(get_env MCP_PORT)"
MCP_PORT="${MCP_PORT:-8060}"
MCP_ALLOWED_HOSTS="$(get_env MCP_ALLOWED_HOSTS)"
if [[ -z "$MCP_ALLOWED_HOSTS" && "${SSH_TARGET#*@}" =~ ^([0-9]+\.[0-9]+\.[0-9]+)\.[0-9]+$ ]]; then
  # Default to the VM's LAN /24 so clients can connect through the VM IP.
  MCP_ALLOWED_HOSTS="${BASH_REMATCH[1]}.*"
fi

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

echo "Syncing repo changes to $SSH_TARGET:$REMOTE_ROOT..."
rsync -az --delete \
  -e "ssh ${SSH_OPTS[*]}" \
  --exclude .git \
  --exclude .env \
  --exclude node_modules \
  --exclude dist \
  --exclude coverage \
  --exclude typedoc-out \
  "$REPO_ROOT"/ "$SSH_TARGET:$REMOTE_ROOT"/

echo "Writing VM .env..."
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "cat > '$REMOTE_ROOT/.env'" <<EOF
BDS_DATA_DIR=$REMOTE_HOME/$REMOTE_DATA
MCP_BRIDGE_TOKEN=$MCP_BRIDGE_TOKEN
MCP_PORT=$MCP_PORT
MCP_ALLOWED_HOSTS=$MCP_ALLOWED_HOSTS
EOF

echo "Rebuilding and restarting MCP bridge..."
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "set -e
  cd '$REMOTE_ROOT'
  docker_cmd='docker'
  if ! docker info >/dev/null 2>&1; then docker_cmd='sudo docker'; fi
  if [ '$NO_CACHE' = '1' ]; then
    \$docker_cmd compose -f docker-compose.vmware.yml build --no-cache bridge
    \$docker_cmd compose -f docker-compose.vmware.yml up -d bridge
  else
    \$docker_cmd compose -f docker-compose.vmware.yml up -d --build bridge
  fi
  if [ '$RESTART_BDS' = '1' ]; then
    \$docker_cmd compose -f docker-compose.vmware.yml restart minecraft-bedrock
  fi
  \$docker_cmd compose -f docker-compose.vmware.yml ps
"

echo
echo "Done. MCP bridge updated at http://${SSH_TARGET#*@}:$MCP_PORT/mcp"
if [[ "$RESTART_BDS" != "1" ]]; then
  echo "BDS was not restarted. Use RESTART_BDS=1 tools/vmware-update.sh for behavior-pack changes."
fi
