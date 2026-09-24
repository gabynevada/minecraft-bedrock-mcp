#!/bin/bash
# SessionStart hook for Claude Code on the web: installs dependencies so
# typecheck, lint, format and tests work in remote sessions.
set -euo pipefail

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

cd "$CLAUDE_PROJECT_DIR"

# Upgrade Bun to the latest release. `bun upgrade` and bun.sh/install are
# unreachable under the web sandbox's network policy, but the npm registry
# is allowed and ships Bun as a native binary. Copy it over ~/.bun/bin/bun
# so every bun on PATH (incl. the /usr/local/bin symlink) is the new one.
latest="$(npm view bun version 2>/dev/null || true)"
if [ -n "$latest" ] && [ "$("$HOME/.bun/bin/bun" --version 2>/dev/null || true)" != "$latest" ]; then
  npm install -g "bun@$latest" --no-audit --no-fund
  mkdir -p "$HOME/.bun/bin"
  install -m 755 "$(npm root -g)/bun/bin/bun.exe" "$HOME/.bun/bin/bun"
  ln -sf "$HOME/.bun/bin/bun" "$HOME/.bun/bin/bunx"
fi
echo "bun $(bun --version)"

# Mirrors CI's install step. Not --frozen-lockfile, so a stale lockfile
# on a branch doesn't block the session from starting.
bun install
