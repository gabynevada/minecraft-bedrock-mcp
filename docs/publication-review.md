# Public-release preparation review

Last review: 2026-12-25, at `3976f5c`. The first was on 2026-10-04. This records
the scope and limits of both; it is not a guarantee that every defect or secret
has been found.

## Identity and licensing

- Upstream: Mming-Lab/minecraft-bedrock-education-mcp, identified in the
  README. It changed from GPL-3.0 to MIT on 2026-02-14, in
  `abb28ee4651ad0681e405ca1f8b2b06610a8ea84`, before the first commit of this
  repository on 2026-05-17.
- Original MIT copyright/permission notice retained; Elvis Nieves Miranda added
  for independent contributions.
- `THIRD_PARTY_NOTICES.md` has the license texts of the runtime dependencies and
  of the Bun runtime inside the compiled bridge, which includes LGPL components.
  For the libraries in Bun it has Bun's own list, not the text of each license.
- The world fixture contains minimal level metadata and a tiny database; no
  game executable, texture pack, or resource pack is included. Its level
  metadata showed no owner/XUID identity fields. See the fixture README for
  regeneration and content-review instructions.

## Publication surface

- 2026-10-04: Gitleaks 8.30.1 scanned branch, tag and pull-request history, 83
  artifacts and 152 workflow-log archives, with no findings.
- 2026-12-25: a scan for common token formats covered all history, the heads of
  120 pull requests, their descriptions and comments, 53 artifacts and 354
  workflow-log archives. It found only test values. This was not Gitleaks, and
  did not look inside binary files.
- Private addresses in the repository are documented examples or test data.
- Commits carry the email address of their author. Pull-request discussions and
  the remaining workflow logs and artifacts become public with the repository.

This does not certify deleted/unreachable objects, external links or
attachments, the contents of forks, or expired/unavailable GitHub logs.

## Dependencies and workflows

- `bun audit` reported no known vulnerabilities on 2026-12-25. The advisories of
  the first review, in development dependencies, are resolved.
- The repository has no Actions secrets and no self-hosted runners. Workflows
  for pull requests get a read-only token. Only the release job can write.

## Final publication steps

1. Make the repository public.
2. Enable GitHub private vulnerability reporting, which `SECURITY.md` relies on,
   and secret scanning with push protection.
3. Check the protection of `main`.
4. Merge a version bump. The release workflow then tests, tags and publishes it.
   See [releases](releases.md).
5. Make the GHCR package public when you want to announce it.
