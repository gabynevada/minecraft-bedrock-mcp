#!/bin/bash
# SessionStart hook for Claude Code on the web: installs dependencies so
# typecheck, lint, format and tests work in remote sessions.
set -euo pipefail

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

cd "$CLAUDE_PROJECT_DIR"

# Install/upgrade Bun to the latest release via the official installer
# (bun.sh/install), which puts it in ~/.bun/bin — the /usr/local/bin/bun
# symlink points there too. The latest version is read from the redirect
# of the releases/latest download URL (the GitHub API is blocked here),
# so the ~30MB download only happens when we're actually out of date.
latest="$(curl -fsS -o /dev/null -w '%{redirect_url}' \
  https://github.com/oven-sh/bun/releases/latest/download/bun-linux-x64.zip 2>/dev/null \
  | sed -n 's#.*/bun-v\([^/]*\)/.*#\1#p' || true)"
current="$("$HOME/.bun/bin/bun" --version 2>/dev/null || true)"
if [ -z "$current" ] || { [ -n "$latest" ] && [ "$current" != "$latest" ]; }; then
  curl -fsSL https://bun.sh/install | bash
fi
echo "bun $(bun --version)"

# Mirrors CI's install step. Not --frozen-lockfile, so a stale lockfile
# on a branch doesn't block the session from starting.
bun install
