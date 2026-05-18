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
