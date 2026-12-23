# Development

[Project overview](../README.md) · [Documentation index](README.md)

This project is **pure ESM** (`"type": "module"`) and runs on the **Bun** runtime.
Use Bun **1.5.0 or newer**. CI and Docker images pin **1.5.0**.

```bash
bun run dev      # run TypeScript source directly (no build step)
bun run build    # type-check + compile the native dist/bedrock-mcp executable
bun start        # run the compiled executable
bun run test:native  # run the test suite as ahead-of-time compiled code
bun run test     # run the test suite in four parallel workers
```

`bun run typecheck` and `bun run typecheck:tests` use
[`bun check`](https://bun.com/docs/runtime/check) with the bridge and test
TypeScript configurations. Only the behavior-pack build uses `tsc`, to emit
the JavaScript modules that Bedrock loads.

## Native executable

`bun run build` uses [`bun compile`](https://bun.com/docs/compiler/executables),
which Bun labels experimental. `src/cli.ts` is the entry point: it runs the bridge,
or calls a running one with `bedrock-mcp call [tool '{"argument":"value"}']`.
`Dockerfile.bridge` ships only this executable, without Bun or the sources.

- It cannot cross-compile. Build on the platform and architecture you target.
- It does not read `.env` or `bunfig.toml`. Set real environment variables.
- Worker paths must stay constant so the compiler can embed them.
- Breakpoints are not supported. Use `bun run debug` on the sources.

`bun run format` and `bun run format:check` use
[`bun fmt`](https://bun.com/docs/format), which reads the existing
`.oxfmtrc.json` options and exclusions without an `oxfmt` dependency.
`bun fmt --changed=origin/main` can format only changes from the main branch.
`bun run lint` uses [`bun lint`](https://bun.com/docs/lint) with type-aware rules.
It reads `.oxlintrc.json` without an `oxlint` dependency.

## Dependency updates

Keep the three `@minecraft` packages on matching `-beta.<version>-stable`
builds for the current stable Bedrock Dedicated Server. The pack requires
Beta APIs, and the npm `latest` and `beta` tags can target different server
versions. Rebuild the pack and run the [real-server tests](INTEGRATION-TESTING.md)
when changing these pins.

The root `overrides` address advisories in the `bedrock-protocol` test bot.
Both pins exceed the versions requested by their consumers. When updating
them, check that `raknet-native` compiles with `cmake-js` and that
`@azure/msal-node` can generate a GUID with `uuid`. Remove each override
when the upstream dependency resolves to a patched version on its own.

## Module conventions

`tsconfig.json` uses `"module"`/`"moduleResolution": "nodenext"`. Under ESM,
relative imports **must include an explicit extension**. Always use the `.js`
extension even though the source files are `.ts` — TypeScript and Bun both
resolve `./foo.js` to `./foo.ts`:

```ts
import { Thing } from "./thing.js"; // resolves thing.ts
import { util } from "../utils/geometry/index.js"; // directory → /index.js
```

CommonJS is **not supported**: no `require`, `module.exports`, `__dirname`, or
`__filename`. Use `import.meta.url` (and `fileURLToPath`) where a module path is
needed.

## Shared bridge and pack sources

Edit the wire types and capability negotiation in `src/transport/task-protocol.ts`
and scan bounds in `src/utils/constants/scan-limits.ts`. Edit the agent protocol at `src/agent/protocol.ts`, block write
protocol at `src/types/block-writes.ts`, and job protocol and scheduler at
`src/jobs/protocol.ts` and `src/jobs/engine.ts`.
`scripts/sync-pack-sources.mjs` generates their pack-compatible copies in
`behavior-pack/src/`. Do not edit those generated copies directly.

`bun run pack:build` installs pack dependencies, synchronizes shared sources,
and compiles the pack. `bun run --cwd behavior-pack sync:check` checks that
copies are current. Commit generated TypeScript copies and compiled scripts
with their canonical source changes.

## Agent development setup

Shared repository instructions live in [AGENTS.md](../AGENTS.md). Project skills
live in [`.agents/skills/`](../.agents/skills/), which Codex discovers automatically.
Claude Code uses the same files through the relative `.claude/skills` symlink.
Edit skills at their canonical `.agents/skills/` paths. Keep reusable evaluation
cases in each skill's `evals/` directory. Store generated evaluation runs and
historical skill snapshots outside the checkout; retain concise findings and
reproduction instructions when they explain current limitations.

Start your harness from this repository. If you use the local `codex-work`
wrapper, a read-only discovery smoke test is:

```bash
codex-work exec --ephemeral --sandbox read-only \
  'Without using tools, list the project skills available in your startup context and summarize the repository instructions from AGENTS.md.'
```

See [integration testing](INTEGRATION-TESTING.md) for fake-world and real-Bedrock checks.
