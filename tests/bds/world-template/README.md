# Tier 2 world template

`mcpworld.mcworld` is a tiny Bedrock world with the **Beta APIs** experiment
enabled. `docker-compose.bds-e2e.yml` imports it (`WORLD` + `FORCE_WORLD_COPY`)
so the behavior pack's `@minecraft/server` / `@minecraft/server-net` scripting
loads. itzg cannot toggle that experiment on a freshly-generated world, which
is why the world is pre-made and committed here.

## One-time bootstrap

The `.mcworld` is **committed** so CI and `bun run test:bds:full` are
hands-off. Regenerate it only if it is missing or the world format changes:

```sh
scripts/make-bds-test-world.sh /path/to/an/experiment-enabled/world
git add -f tests/bds/world-template/mcpworld.mcworld
```

Good sources for the world directory:

- your existing `$BDS_DATA_DIR/worlds/<LEVEL_NAME>` (per `docker-compose.yml`
  it was created with Beta APIs enabled), or
- any flat creative world you generate once in Minecraft with **Settings →
  Experiments → Beta APIs** turned on (a fresh flat world is ~1–2 MB).

See `docs/INTEGRATION-TESTING.md` for the full Tier 2 runbook.

## Provenance and distribution

This repository's fixture is a minimal BDS world used for automated tests and
first-run setup, not a personal played world. The committed archive contains
level metadata, a tiny world database, the world name, and pack activation;
it contains no BDS executable, textures, or resource packs. The generator is
`scripts/make-bds-test-world.sh` and experiment configuration is implemented in
`scripts/inject-experiments.ts`.

If replacing the fixture, generate a new disposable world, never a personal or
third-party map. Inspect the archive for player data and imported content before
committing it. Minecraft and its binaries remain subject to Mojang's terms;
the repository MIT license covers this project's code.
