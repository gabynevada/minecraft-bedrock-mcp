#!/usr/bin/env bash
# Assemble a fresh-world import for itzg without modifying the template.
set -euo pipefail
cd "$(dirname "$0")/.."
out="${1:-.local/mcp-pack.zip}"
mkdir -p "$(dirname "$out")"
out="$(cd "$(dirname "$out")" && pwd)/$(basename "$out")"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
unzip -q tests/bds/world-template/mcpworld.mcworld -d "$stage"
rm -f "$stage/world_behavior_packs.json" "$stage/level.dat_old"
mkdir -p "$stage/data/scripts"
cp behavior-pack/manifest.json behavior-pack/permissions.json LICENSE "$stage/data/"
cp -R behavior-pack/scripts/. "$stage/data/scripts/"
# zip updates an existing archive; remove it first to avoid retaining old files.
rm -f "$out"
(cd "$stage" && zip -q -r -X "$out" .)
echo "Assembled $out"
