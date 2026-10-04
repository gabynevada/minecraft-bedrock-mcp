# Public-release preparation review

Review date: 2026-10-04. This records the scope and limits of the initial
publication review; it is not a guarantee that every defect or secret has been
found.

## Identity and licensing

- Display name: Bedrock MCP Bridge; description: in-world MCP automation for
  Minecraft Bedrock. Existing repository URL retained for discoverability.
- Upstream: Mming-Lab/minecraft-bedrock-education-mcp, identified in the initial
  README. Its MIT-change commit is `abb28ee4651ad0681e405ca1f8b2b06610a8ea84`.
- Original MIT copyright/permission notice retained; Elvis Nieves Miranda added
  for independent contributions.
- Runtime dependency license texts collected for 17 packages in
  `THIRD_PARTY_NOTICES.md`. Docker and release packages include project notices.
- The world fixture contains minimal level metadata and a tiny database; no
  game executable, texture pack, or resource pack is included. Its level
  metadata showed no owner/XUID identity fields. See the fixture README for
  regeneration and content-review instructions.

## Publication surface

Gitleaks 8.30.1 was downloaded from its official release and verified against
the release checksum list. The scan covered fetched branch/tag history and
pull-request head refs, with no findings. A tracked-file check found no personal
home-directory paths; private-IP matches were documented examples/test fixtures.

GitHub review inventory: 219 workflow runs, 83 artifacts, and 30 issue/PR bodies;
there were no issue comments or inline review comments at review time. All 83
artifact archives and 152 available workflow-log archives were downloaded and
scanned, with no Gitleaks findings. Logs for 67 older runs were unavailable and
could not be reviewed. The private-IP reference in PR 5 was configuration
example text. Raw audit downloads and reports remain outside the repository.

This review does not certify deleted/unreachable objects, external links or
attachments, the contents of forks, or expired/unavailable GitHub logs.

## Dependency findings

The registry audit reported advisories for the development/test dependency
chains containing `axios@0.21.4`, `tar@4.4.19`, and `uuid@8.3.2`. They originate
from `bedrock-protocol` through `raknet-native/cmake-js` and
`prismarine-auth/@azure/msal-node`. Some have high/critical severity. No audited
package was in the bridge's 17-package runtime graph.

The production image now installs only production dependencies. Development
installations and test images still contain these dependencies; do not use
those images as production bridge images. Updating the upstream test-client
chain and validating native/network compatibility remains follow-up work.
No incompatible major-version override was applied to hide these findings.
Dependabot configuration and repository vulnerability alerts are enabled/prepared.

## Validation

- Typechecking (source and tests), lint, formatting, build, and generated-pack
  synchronization passed.
- 979 unit tests passed, with zero failures.
- The release bundle was extracted outside the checkout and the documented
  persistent setup run against BDS 1.26.52.3. Docker-only installation was also
  checked with no host `node_modules` or behavior-pack dependencies.
- All six real-BDS core suites passed, including 12 basic checks (zero skips),
  seven scan groups, 18 catalog groups, native block contracts and resources.
- A real MCP world-time request completed; a world dynamic-property marker
  survived a BDS restart. Setup refused to overwrite existing credentials.
- Unauthenticated MCP requests returned HTTP 401; port 8059 was not published.
- Image inspection confirmed LICENSE and runtime notices were present and
  `bedrock-protocol` was absent from the production installation.

## Final publication steps

The prepared initial release is v0.1.0. Merge the preparation change after CI
passes to activate version-change release automation (private repositories
produce drafts). Review its artifacts and switch repository visibility when
ready; visibility changes alone do not publish existing drafts. Enable
GitHub private vulnerability reporting and push protection after publication;
verify default-branch protection and GHCR package visibility separately.
