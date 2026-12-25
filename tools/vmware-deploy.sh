#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  tools/vmware-deploy.sh user@VM_IP

Environment overrides:
  REMOTE_ROOT=minecraft-bedrock-mcp   Repo path under the remote user's home.
  REMOTE_DATA=minecraft-bedrock/data  BDS data path under the remote user's home.
  INSTALL_DOCKER=1                   Install Docker if missing.
  INSTALL_BINFMT=1                   Install amd64 emulation on non-x86_64 VMs.
  STOP_LOCAL=1                       Stop local minecraft-bedrock before copying data.
  START_REMOTE=1                     Start the VMware compose stack after sync.
  SSH_KEY=~/.ssh/id_ed25519          Private SSH key (default: ssh agent/config).

The VM must use VMware Fusion bridged networking, not NAT/shared networking.
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" || $# -ne 1 ]]; then
  usage
  exit $([[ $# -eq 1 ]] && [[ "${1:-}" =~ ^(-h|--help)$ ]] && echo 0 || echo 2)
fi

SSH_TARGET="$1"
REMOTE_ROOT="${REMOTE_ROOT:-minecraft-bedrock-mcp}"
REMOTE_DATA="${REMOTE_DATA:-minecraft-bedrock/data}"
INSTALL_DOCKER="${INSTALL_DOCKER:-1}"
INSTALL_BINFMT="${INSTALL_BINFMT:-1}"
STOP_LOCAL="${STOP_LOCAL:-1}"
START_REMOTE="${START_REMOTE:-1}"
SSH_KEY="${SSH_KEY:-}"
SSH_OPTS=(-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null)

if [[ -f "$SSH_KEY" ]]; then
  SSH_OPTS+=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$REPO_ROOT/.env"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing $ENV_FILE. Create it before deploying." >&2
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

LOCAL_DATA="$(get_env BDS_DATA_DIR)"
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

if [[ -z "$LOCAL_DATA" || ! -d "$LOCAL_DATA" ]]; then
  echo "BDS_DATA_DIR from .env does not exist: ${LOCAL_DATA:-<empty>}" >&2
  exit 1
fi

# BDS would create a new, empty world instead of using the existing one.
WORLDS="$(ls "$LOCAL_DATA/worlds" 2>/dev/null || true)"
if [[ -n "$WORLDS" && ! -d "$LOCAL_DATA/worlds/$WORLD_NAME" ]]; then
  echo "There is no world named '$WORLD_NAME'. Set LEVEL_NAME in .env to one of:" >&2
  echo "$WORLDS" >&2
  exit 1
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

if [[ "$STOP_LOCAL" == "1" ]]; then
  echo "Stopping local BDS so the world data is copied consistently..."
  docker compose -f "$REPO_ROOT/docker-compose.yml" stop minecraft-bedrock >/dev/null
fi

if [[ "$INSTALL_DOCKER" == "1" ]]; then
  echo "Ensuring Docker is installed on the VM..."
  ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'set -e
    if ! command -v docker >/dev/null 2>&1; then
      curl -fsSL https://get.docker.com | sudo sh
      sudo usermod -aG docker "$USER" || true
    fi
  '
fi

if [[ "$INSTALL_BINFMT" == "1" ]]; then
  echo "Ensuring amd64 container emulation is available when needed..."
  ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'set -e
    arch="$(uname -m)"
    docker_cmd="docker"
    if ! docker info >/dev/null 2>&1; then docker_cmd="sudo docker"; fi
    if [ "$arch" != "x86_64" ] && [ "$arch" != "amd64" ]; then
      $docker_cmd run --privileged --rm tonistiigi/binfmt --install amd64
    fi
  '
fi

echo "Creating remote directories..."
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "mkdir -p '$REMOTE_ROOT' '$REMOTE_DATA'"
REMOTE_HOME="$(ssh "${SSH_OPTS[@]}" "$SSH_TARGET" 'printf %s "$HOME"')"

echo "Syncing repo to $SSH_TARGET:$REMOTE_ROOT..."
rsync -az \
  -e "ssh ${SSH_OPTS[*]}" \
  --exclude .local \
  --exclude .git \
  --exclude .env \
  --exclude node_modules \
  --exclude dist \
  --exclude coverage \
  "$REPO_ROOT"/ "$SSH_TARGET:$REMOTE_ROOT"/

echo "Syncing BDS data to $SSH_TARGET:$REMOTE_DATA..."
rsync -az -e "ssh ${SSH_OPTS[*]}" --delete "$LOCAL_DATA"/ "$SSH_TARGET:$REMOTE_DATA"/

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

if [[ "$START_REMOTE" == "1" ]]; then
  echo "Starting BDS and MCP bridge on the VM..."
  ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "set -e
    cd '$REMOTE_ROOT'
    docker_cmd='docker'
    if ! docker info >/dev/null 2>&1; then docker_cmd='sudo docker'; fi
    \$docker_cmd compose -f docker-compose.vmware.yml up -d --build --wait --wait-timeout 240
    \$docker_cmd compose -f docker-compose.vmware.yml ps
  "
fi

echo
echo "Done. Test Minecraft direct connect against the VM's LAN IP on port 19132."
echo "If direct connect works, check Play -> Friends -> LAN Games for $SERVER_NAME."
