#!/usr/bin/env bash
# Install the Blood toolchain that blood/package.blood pins, for CI and for a first setup.
# Existing toolchains and the default one of this account stay as they are.
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(sed -n 's/^ *toolchain: "\(.*\)"$/\1/p' blood/package.blood)"
# From SHA256SUMS.txt of the release. Change these together with the version.
case "$version $(uname -sm)" in
  "0.0.30 Linux x86_64") name=linux-x86_64 sum=634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab ;;
  "0.0.30 Linux aarch64") name=linux-arm64 sum=db755c912a1de54152ba1cb7bebcc0cf7266356416df4f29e650df3bae96a387 ;;
  "0.0.30 Darwin arm64") name=macos-arm64 sum=302e8fa1c7cdf15822870f8c4577eb7fd1f4796f06beedba6f545f2ac55007ed ;;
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
