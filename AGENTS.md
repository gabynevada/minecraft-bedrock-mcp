# Minecraft Bedrock MCP

This repo implements a TypeScript MCP bridge and a Minecraft Bedrock behavior
pack. The pack polls the bridge over HTTP; there is no `/connect` step.

## Project layout

- `src/`: MCP server, tools, and bridge. `src/cli.ts` is the entry point of the
  native executable that `bun run build` compiles.
- `behavior-pack/src/`: in-game code; `behavior-pack/scripts/` is committed
  compiler output. Rebuild the pack when changing its source.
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

## Harness configuration

Keep shared project guidance in `AGENTS.md` and shared skills in
`.agents/skills/`. Keep harness-specific settings in `.claude/` and `.codex/`.
The Claude skills symlink must remain relative so it works in other checkouts.

MCP setup is documented in `README.md`. Codex configuration starts from
`.codex/config.example.toml`; the local `.codex/config.toml` is gitignored.
Bridge credentials come from the environment; do not commit credentials.
