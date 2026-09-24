#!/bin/bash
# SessionStart hook for Claude Code on the web: installs dependencies so
# typecheck, lint, format and tests work in remote sessions.
set -euo pipefail

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

cd "$CLAUDE_PROJECT_DIR"

# Mirrors CI's install step. Not --frozen-lockfile, so a stale lockfile
# on a branch doesn't block the session from starting.
bun install
