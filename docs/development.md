# Development

[Project overview](../README.md) · [Documentation index](README.md)

This project is **pure ESM** (`"type": "module"`) and runs on the **Bun** runtime.

```bash
bun run dev      # run TypeScript source directly (no build step)
bun run build    # type-check + emit ESM to dist/ via tsc
bun start        # run the compiled dist/server-pack.js
bun test         # run the test suite
```

After switching revisions that remove or rename source files, remove `dist/`
before running `bun run build`. TypeScript emits current modules but does not
delete obsolete output from earlier builds.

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

Edit the canonical agent protocol at `src/agent/protocol.ts` and job protocol
and scheduler at `src/jobs/protocol.ts` and `src/jobs/engine.ts`.
`scripts/sync-pack-sources.mjs` generates their pack-compatible copies in
`behavior-pack/src/`. Do not edit those generated copies directly.

`bun run pack:build` installs pack dependencies, synchronizes shared sources,
and compiles the pack. `npm --prefix behavior-pack run sync:check` checks that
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
