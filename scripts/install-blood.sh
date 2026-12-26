#!/usr/bin/env bash
# Install the Blood toolchain that blood/package.blood pins, for CI and for a first setup.
# Existing toolchains and the default one of this account stay as they are.
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(sed -n 's/^ *toolchain: "\(.*\)"$/\1/p' blood/package.blood)"
# From SHA256SUMS.txt of the release. Change these together with the version.
case "$version $(uname -sm)" in
  "0.0.23 Linux x86_64") name=linux-x86_64 sum=22bc7b4896607dfc0d69dab91db54416b94367b81646e77d12054f682866ec9a ;;
  "0.0.23 Linux aarch64") name=linux-arm64 sum=d91624e00ac7560d213b17b6e0e44bd147710971a15a4fbd6985bf6efb506d7e ;;
  "0.0.23 Darwin arm64") name=macos-arm64 sum=f211878a859e2c230a952092a10b07979783afc18d68ab321f4ea927c3e34355 ;;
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
