# Development

[Project overview](../README.md) · [Documentation index](README.md)

This project is **pure ESM** (`"type": "module"`) and runs on the **Bun** runtime.
Use Bun **1.5.0 or newer**. CI and Docker images pin **1.5.0**.

```bash
bun run dev      # run TypeScript source directly (no build step)
bun run build    # type-check + emit ESM to dist/ via tsc
bun start        # run the compiled dist/server-pack.js
bun run test     # run the test suite in four parallel workers
```

`bun run typecheck` and `bun run typecheck:tests` use
[`bun check`](https://bun.com/docs/runtime/check) with the bridge and test
TypeScript configurations. Keep TypeScript installed: `bun run build` and the
behavior-pack build still use `tsc` to emit JavaScript and declaration files.

`bun run format` and `bun run format:check` use
[`bun fmt`](https://bun.com/docs/format), which reads the existing
`.oxfmtrc.json` options and exclusions without an `oxfmt` dependency.
`bun fmt --changed=origin/main` can format only changes from the main branch.
`bun run lint` uses [`bun lint`](https://bun.com/docs/lint) with type-aware rules.
It reads `.oxlintrc.json` without an `oxlint` dependency.

After switching revisions that remove or rename source files, remove `dist/`
before running `bun run build`. TypeScript emits current modules but does not
delete obsolete output from earlier builds.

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
