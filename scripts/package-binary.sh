#!/usr/bin/env bash
# Compile, smoke-test and archive the bridge executable for this platform.
set -euo pipefail
cd "$(dirname "$0")/.."
bun run build
bun run test:smoke
bun scripts/third-party-notices.mjs
version="$(bun -e 'console.log(require("./package.json").version)')"
platform="$(bun -p '`${process.platform}-${process.arch}`')"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp dist/bedrock-mcp LICENSE THIRD_PARTY_NOTICES.md "$stage/"
mkdir -p release
archive="release/bedrock-mcp-native-$version-$platform.tar.gz"
tar -czf "$archive" -C "$stage" bedrock-mcp LICENSE THIRD_PARTY_NOTICES.md
echo "Prepared $archive"
