# Releases

Bedrock MCP Bridge is experimental. Release notes must state the bridge version,
behavior-pack version, tested BDS version, required MCP protocol, and known
limitations. Package version 2.0.0 predates the public launch; do not assume it
means compatibility with all Bedrock versions.

## Local artifacts

```sh
bun install --frozen-lockfile
bun run release:package
```

This builds the pack and bridge and creates `release/` containing:

- `bedrock-mcp-pack-VERSION.mcpack`: compiled add-on, manifest, and MIT notice.
- `bedrock-mcp-bridge-VERSION.tar.gz`: source, compiled bridge, setup and deployment
  files, world fixture, documentation, and runtime dependency notices. Extract
  it into an empty directory and follow the Docker-only quick start in the README.
- `SHA256SUMS`: checksums for both artifacts.

No BDS executable, local `.env`, personal world, or installed dependency tree
is bundled. BDS is downloaded separately after the operator accepts its EULA.
The fixture is a minimal generated world; see its provenance notes in
`tests/bds/world-template/README.md` in the repository.

`THIRD_PARTY_NOTICES.md` is generated from installed runtime dependencies by
`scripts/third-party-notices.mjs`. Regenerate and commit it after dependency
updates. The Docker build generates the same notices from its production
installation. Dependencies retain their own licenses. Container base-image
components retain the licenses/notices provided by their upstream images.

## Publish

1. Run all CI checks and real-BDS core tests. Verify a clean setup and persistence
   across a server restart. Inspect the archive contents for unintended files.
2. Update version metadata and write release notes, including migration steps.
3. Push a `vVERSION` tag that matches `package.json`. The release workflow builds
   artifacts and a GHCR bridge image, then creates a **draft** GitHub release.
4. Inspect the draft, attach test results and known limitations, and publish it.
   For an experimental release, mark it as a prerelease.
5. Ensure the GHCR package is public when announcing a public release. Its
   visibility is separate from the repository's visibility.

GitHub source archives include the root LICENSE automatically. Retain all
applicable license texts when repackaging. Do not bundle Minecraft binaries or
third-party game assets.
