#!/usr/bin/env bash
# Install the Blood toolchain that blood/package.blood pins, for CI and for a first setup.
# Existing toolchains and the default one of this account stay as they are.
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(sed -n 's/^ *toolchain: "\(.*\)"$/\1/p' blood/package.blood)"
# From SHA256SUMS.txt of the release. Change these together with the version.
case "$version $(uname -sm)" in
  "0.0.20 Linux x86_64") name=linux-x86_64 sum=84c56ebaf9043debfb346ecb1e1463bfe58f95ad533884f2b26b890d7d7d91c7 ;;
  "0.0.20 Linux aarch64") name=linux-arm64 sum=0a743a752bc9577bb88f3b4a73ca159025f5397d893754c868adaec1799b280c ;;
  "0.0.20 Darwin arm64") name=macos-arm64 sum=37dc883a2d77a5331526331da3afc10ed796ebaae739c5d676e05614f3cd4d92 ;;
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
