#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bun run pack:build
bun run build
bun scripts/third-party-notices.mjs
version="$(bun -e 'console.log(require("./package.json").version)')"
mkdir -p release
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp behavior-pack/manifest.json behavior-pack/permissions.json LICENSE "$stage/"
cp -R behavior-pack/scripts "$stage/scripts"
pack="$PWD/release/bedrock-mcp-pack-$version.mcpack"
rm -f "$pack"
(cd "$stage" && zip -q -r -X "$pack" .)
# An explicit allowlist prevents inclusion of .env, credentials, and local worlds.
tar -czf "release/bedrock-mcp-bridge-$version.tar.gz" \
  README.md LICENSE THIRD_PARTY_NOTICES.md CONTRIBUTING.md SECURITY.md \
  package.json bun.lock tsconfig.json AGENTS.md .agents/skills Dockerfile.bridge .dockerignore .env.example .mcp.json .codex/config.example.toml \
  compose.quickstart.yml src dist docs \
  behavior-pack/manifest.json behavior-pack/permissions.json behavior-pack/scripts \
  behavior-pack/src behavior-pack/package.json behavior-pack/package-lock.json behavior-pack/tsconfig.json behavior-pack/.npmrc \
  scripts tools/mcp-client.ts tests/bds/bds-permissions.json \
  tests/bds/world-template/mcpworld.mcworld tests/bds/world-template/README.md
(cd release && shasum -a 256 "bedrock-mcp-pack-$version.mcpack" "bedrock-mcp-bridge-$version.tar.gz" > SHA256SUMS)
echo "Release artifacts prepared in release/ (not published)."
