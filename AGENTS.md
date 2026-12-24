# Minecraft Bedrock MCP

This repo implements a TypeScript MCP bridge and a Minecraft Bedrock behavior
pack. The pack polls the bridge over HTTP; there is no `/connect` step.

## Project layout

- `src/`: MCP server, tools, and bridge. `src/cli.ts` is the entry point of the
  native executable that `bun run build` compiles.
- `behavior-pack/src/`: in-game code; `behavior-pack/scripts/` is committed
  compiler output. Rebuild the pack when changing its source.
- `blood/`: the same bridge in the language Blood, with the comparisons of both
  in `blood/parity/`. See "Two bridges".
- `tests/`: Bun tests and real-Bedrock integration fixtures.
- `.agents/skills/`: canonical project skills, including their scripts and
  references. `.claude/skills` is a relative symlink to this directory.
- Reusable skill evaluation cases live in each skill's `evals/` directory.
  Keep generated runs and historical skill snapshots outside the checkout.

## Development

Install dependencies with `bun install --frozen-lockfile`. Use the scripts in
`package.json`: `bun run typecheck`, `bun run typecheck:tests`, `bun run lint`,
`bun run format:check`, `bun run test`, and `bun run build`. Run checks relevant to
the change. CI runs all of these after `bun run pack:build` and checks that
the committed pack output matches its source.

Shared sources are canonical in `src/transport/task-protocol.ts`,
`src/utils/constants/scan-limits.ts`, `src/agent/protocol.ts`,
`src/types/block-writes.ts`, and `src/jobs/{protocol,engine}.ts`.
`bun run pack:build` generates their pack-compatible copies with
`scripts/sync-pack-sources.mjs` before compiling.
Edit the canonical sources, and commit the generated pack sources and scripts.
Use `bun run --cwd behavior-pack sync:check` to check for stale copies.

For changes that need real Minecraft validation, use the `local-test-world`
skill. For in-game building, player actions, and verification, select the
matching skill under `.agents/skills/`.

## Two bridges

The TypeScript bridge in `src/` is the reference, and the only one that is
released and deployed. The bridge in `blood/` does the same with the same
behavior pack. Blood is pre-alpha and its TLS is unaudited, so do not deploy it.

- Change what the bridge does in both, in the same pull request: tools, schemas,
  messages, resources, limits, settings, and tasks for the pack. Start with
  `src/` and its tests. `blood/README.md` says which file is the counterpart.
- Then run the comparisons: `bun run blood:check`, `bun run blood:build` and
  `bun run blood:parity`. The last takes about 15 minutes. While you work,
  `bun run blood:parity --only=tools,agents` runs a few of them. Run nothing
  heavy beside them, since some are about time.
- Add a case to `blood/parity/` for new behavior. A difference that has to stay
  goes into the list of the script with its reason. Never loosen a comparison to
  make it pass.
- A bug in both is fixed in both. If the comparisons find one in `src/`, fix it
  there first.
- `scripts/install-blood.sh` installs the version that `blood/package.blood`
  pins. For a new version, change it there and the checksums in the script.
- Give the comparisons no real `TYPESAFE_API_KEY`. They use a fake decision service.

The workflow `Blood` runs all of this on Linux. It is not a required check. If a
change to `src/` has to go in without its counterpart, say so in the pull request.

## Harness configuration

Keep shared project guidance in `AGENTS.md` and shared skills in
`.agents/skills/`. Keep harness-specific settings in `.claude/` and `.codex/`.
The Claude skills symlink must remain relative so it works in other checkouts.

MCP setup is documented in `README.md`. Codex configuration starts from
`.codex/config.example.toml`; the local `.codex/config.toml` is gitignored.
Bridge credentials come from the environment; do not commit credentials.
