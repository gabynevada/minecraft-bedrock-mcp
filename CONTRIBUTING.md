# Contributing

Bedrock MCP Bridge welcomes bug reports, documentation improvements, and focused
pull requests. Maintained by [Elvis Nieves Miranda](https://github.com/gabynevada).

## Before making changes

For a bug, include the bridge commit/version, BDS version, operating system,
MCP client, reproduction steps, and expected versus actual behavior. Remove
credentials and private player/world information from logs. Report security
issues using [SECURITY.md](SECURITY.md), not public issues.

Discuss substantial changes in an issue before implementation. Keep pull
requests focused and explain the user-visible behavior and validation.

## Development

Use a Git clone for development; release bundles are intended for deployment.

Install Bun 1.5.0+ and Docker with Compose for real-game testing.

```sh
bun install --frozen-lockfile
bun run pack:build
bun run typecheck
bun run typecheck:tests
bun run lint
bun run format:check
bun run test
bun run build
```

Read [AGENTS.md](AGENTS.md) and [development conventions](docs/development.md).
Edit shared protocol and scheduler code in its canonical `src/` location;
`bun run pack:build` synchronizes and compiles the pack. Include generated pack
changes in your pull request. Do not edit generated files independently.

For pack, tool, or rendering changes, follow the
[real-Bedrock test runbook](.agents/skills/local-test-world/SKILL.md).
`bun run test:bds:full` runs the core real-game suites in a disposable world.
Never use your personal world for automated tests.

A change to what the bridge does also belongs in `blood/`, the same bridge in
Blood. [AGENTS.md](AGENTS.md) explains how the two are kept in step. If you cannot
do that part, say so in the pull request.

## Licensing and conduct

Contributions are provided under the project's [MIT license](LICENSE).
Preserve third-party license notices and identify the source of imported code
or assets. Do not submit game binaries, credentials, or personal world saves.

Be respectful, discuss the work rather than the person, and avoid harassment
or sharing others' private information. The maintainer may moderate issues
and pull requests that violate these expectations.
