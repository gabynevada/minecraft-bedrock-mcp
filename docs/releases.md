# Releases

Bedrock MCP Bridge is experimental. Release notes must state the bridge version,
behavior-pack version, tested BDS version, required MCP protocol, and known
limitations. Public versioning starts at **0.1.0**. Versions below 1.0 are
experimental and may introduce breaking changes. The behavior pack has its own
manifest version; it is not downgraded when resetting the project release version.

## Local artifacts

```sh
bun install --frozen-lockfile
bun run release:package
```

This builds the pack and creates `release/` containing:

- `bedrock-mcp-pack-VERSION.mcpack`: compiled add-on, manifest, and MIT notice.
- `bedrock-mcp-bridge-VERSION.tar.gz`: source, setup and deployment
  files, world fixture, documentation, and runtime dependency notices. Extract
  it into an empty directory and follow the Docker-only quick start in the README.
- `SHA256SUMS`: checksums for these artifacts and any native archives present.

`bun run release:binary` compiles, smoke-tests and packages the bridge executable
as `bedrock-mcp-native-VERSION-OS-ARCH.tar.gz` for the current platform. It needs
no Bun installation at run time. Linux archives require glibc; the Docker image
builds its own musl executable.

No BDS executable, local `.env`, personal world, or installed dependency tree
is bundled. BDS is downloaded separately after the operator accepts its EULA.
The fixture is a minimal generated world; see its provenance notes in
`tests/bds/world-template/README.md` in the repository.

`THIRD_PARTY_NOTICES.md` is generated from installed runtime dependencies by
`scripts/third-party-notices.mjs`, and from `scripts/licenses/` for the Bun runtime
inside the compiled bridge. Regenerate and commit it after dependency updates. A new
Bun version needs the `LICENSE.md` of its release there; the script fails without it. The Docker build generates the same notices from its production
installation. Dependencies retain their own licenses. Container base-image
components retain the licenses/notices provided by their upstream images.

## Automated releases

Merge a pull request that changes `package.json`'s `version` on `main`.
That is the release trigger: no manual tag or upload is needed. The MCP server
and included client read the same package version automatically.

The release workflow:

1. Detects a version change; ordinary commits with the same version are skipped.
2. Compiles native archives on Linux x64, Linux arm64 and macOS arm64 runners,
   then builds the pack, source archive, checksums, and dependency notices.
3. Runs typechecks, lint, formatting, unit tests (interpreted and compiled), generated-output checks, and
   the real-BDS core suites. Failure stops publication.
4. Creates `vVERSION` at the tested commit, builds and pushes the versioned GHCR
   image, and attaches the release artifacts.
5. Keeps the release **draft while the repository is private**. Once the
   repository is public, future version changes publish automatically. Versions
   below 1.0 and versions with prerelease suffixes are marked as prereleases.

An existing published version is never overwritten. For failed/unpublished
releases, use **Actions → Release → Run workflow** on `main` or the matching
version tag. If the version tag already exists, the workflow requires it to
point to the exact commit being built. It never moves a tag. Bump the version
when releasing different code. A matching tag pushed manually is also supported.

Changing repository visibility alone does not publish an existing draft.
For the first public release, make the repository public and then merge a version
bump. The tag `v0.1.0` marks a draft that was never published; do not reuse it.

Before merging a version bump, document compatibility, migration steps, and
known limitations in the PR; GitHub generates notes from the merged changes.
The `GITHUB_TOKEN` needs only the workflow's declared contents/package write
permissions. Tag creation and publication happen in the same workflow, so no
personal access token or chained tag-trigger workflow is required.

GHCR package visibility is separate from repository visibility. Make the package
public when you choose to announce it. The source bundle can always build the
bridge locally, without access to a prebuilt image.

GitHub source archives include the root LICENSE automatically. Retain all
applicable license texts when repackaging. Do not bundle Minecraft binaries or
third-party game assets.
