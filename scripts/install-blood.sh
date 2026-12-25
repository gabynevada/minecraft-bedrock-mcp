#!/usr/bin/env bash
# Install the Blood toolchain that blood/package.blood pins, for CI and for a first setup.
# Existing toolchains and the default one of this account stay as they are.
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(sed -n 's/^ *toolchain: "\(.*\)"$/\1/p' blood/package.blood)"
# From SHA256SUMS.txt of the release. Change these together with the version.
case "$version $(uname -sm)" in
  "0.0.22 Linux x86_64") name=linux-x86_64 sum=f2189452575967f00d754e8a9c67dc6a915f9d8e8110b65514dcf52547e20b7b ;;
  "0.0.22 Linux aarch64") name=linux-arm64 sum=2a40114ff137097ea3910351f8859762712af567d5d4387ccf92ed15071da468 ;;
  "0.0.22 Darwin arm64") name=macos-arm64 sum=c25990eff1787df0a1be04a66173f5f46c32d0c9c90766ec3b28a70d6f17d5c4 ;;
  *) echo "No checksum for Blood $version on $(uname -sm)." >&2; exit 1 ;;
esac
target="$HOME/.blood/toolchains/v$version"
if [[ ! -x "$target/blood" ]]; then
  mkdir -p "$HOME/.blood/toolchains"
  # On the same disk, so that a half-unpacked toolchain never takes the final name.
  stage="$(mktemp -d "$HOME/.blood/toolchains/.stage.XXXXXX")"
  trap 'rm -rf "$stage"' EXIT
  archive="$stage/blood.tar.gz"
  curl -fsSL --retry 3 -o "$archive" \
    "https://github.com/anomalyco/blood/releases/download/v$version/blood-$version-$name.tar.gz"
  if [[ "$(uname -s)" == Darwin ]]; then actual="$(shasum -a 256 "$archive")"; else actual="$(sha256sum "$archive")"; fi
  if [[ "${actual%% *}" != "$sum" ]]; then
    echo "The archive of Blood $version has another checksum: ${actual%% *}" >&2
    exit 1
  fi
  mkdir "$stage/blood"
  tar -xzf "$archive" -C "$stage/blood"
  mv "$stage/blood" "$target"
fi
if [[ -n "${GITHUB_PATH:-}" ]]; then echo "$target" >>"$GITHUB_PATH"; fi
echo "Blood $version is in $target. Put that in your PATH."
