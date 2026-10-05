---
name: local-test-world
description: Run a real Minecraft Bedrock server locally in Docker (itzg BDS + this repo's MCP bridge + behavior pack, on a flat test world with a prebuilt scene) to test MCP tools and behavior-pack changes against actual Minecraft, then redeploy after edits and tear it down. Use whenever a change needs checking in the real game rather than the fake-world unit tests - a new or changed tool, anything in behavior-pack/src, scan/look image rendering, a bug that only reproduces in real Minecraft - or when the user says "test it locally", "spin up the server", "run BDS in a container", "try it in a real world", or asks how the local test stack works.
---

# local-test-world

A disposable, real Bedrock Dedicated Server on your machine, driven through the
same MCP bridge the agent uses in production. It reuses
`docker-compose.bds-e2e.yml` but starts only `minecraft-bedrock` and `bridge`.
The optional `bot` service provides an idle network player. The default skill
startup leaves it off; managed simulated players are enabled through bridge
agent profiles when testing gameplay controls.

- World: a flat creative world with Beta APIs on
  (`tests/bds/world-template/mcpworld.mcworld`). It runs offline, with cheats
  on and peaceful difficulty.
- MCP endpoint: `http://localhost:8060/mcp`, bearer token `e2e-token`
  (or `$MCP_BRIDGE_TOKEN` if it was set when the stack started).

Pick the cheapest tier that can catch the bug:

| Tier           | Command                         | Cost                                 | Catches                                                                                      |
| -------------- | ------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------- |
| Fake world     | `bun test`, `bun run test:auto` | seconds                              | Server and tool logic, schemas, wiring.                                                      |
| **This stack** | `bds.sh …`, `call.ts …`         | under a minute to boot, then seconds | Real block, scripting and raycast behavior; what renders actually look like.                 |
| One-shot e2e   | `bun run test:bds:full`         | same compose, auto teardown          | Scripted pass/fail, including the optional network-player tier when protocol versions match. |

The fake world (`tests/helpers/fake-world.ts`) re-implements the pack's task
handlers and cannot prove native engine semantics. Some `bun test` suites
also exercise pack modules with test adapters. Use this stack for actual
Bedrock blocks, entities, commands, and rendering. Update fake counterparts
and native fixtures when changing a handler's inputs or outputs.

## Quick start

Paths below are relative to the repo root. Both scripts locate the repo
themselves, but your shell's working directory can reset between commands, so
prefix each command with `cd <repo> &&` when in doubt.

```sh
# 1. Is it already up? Prints container state and "pack: answering" or not.
.agents/skills/local-test-world/scripts/bds.sh status

# 2. If not: compile the pack, boot BDS + bridge, wait for the pack, build the scene.
.agents/skills/local-test-world/scripts/bds.sh up --scene

# 3. Call tools. Images land in /tmp/mc-local/<label>-<n>.png
bun .agents/skills/local-test-world/scripts/call.ts scan '{"action":"survey","bounds":{"min":{"x":11,"z":-1},"max":{"x":22,"z":10}}}' --label pond
bun .agents/skills/local-test-world/scripts/call.ts scan '{"action":"inspect","bounds":{"min":{"x":-3,"y":-61,"z":-4},"max":{"x":11,"y":-48,"z":10}}}' --label house
bun .agents/skills/local-test-world/scripts/call.ts look '{"x":15.5,"y":-58.4,"z":15.5,"look_at_x":4,"look_at_y":-58,"look_at_z":3}' --label yard
```

`call.ts` prints the tool's text and saves every image (override the folder
with `MC_SHOTS`). Open the PNGs with the Read tool to actually look at them.
That is the point of this stack: judge the real output, not just the exit code.

`up` always compiles `behavior-pack/src` first, so a fresh `up` runs your
current pack code. The very first run pulls the itzg image and builds the
bridge image, which can take a few minutes. After that, `up` from nothing takes
about 40 s and a BDS restart takes 10–20 s. BDS runs as amd64 under emulation
on Apple Silicon, so `look` frames take about 3 s.

## After you change code (stack already running)

The two containers pick up changes differently. Run the command that matches
what you touched:

| You changed                         | Run                                                                                                          | What it does                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `behavior-pack/src/**`              | `bds.sh pack --scene`                                                                                        | Compiles to `scripts/main.js`, re-zips, deletes the installed pack copy, restarts BDS, then confirms by checksum that BDS installed your build. |
| `src/**` (server or tools)          | `bds.sh bridge`                                                                                              | Rebuilds the bridge image and waits for the pack to reconnect. The world and scene survive.                                                     |
| Env in `docker-compose.bds-e2e.yml` | `docker compose -f docker-compose.bds-e2e.yml up -d --force-recreate minecraft-bedrock`, then `bds.sh scene` | Recreates the BDS container with the new env.                                                                                                   |
| Nothing, want a clean world         | `bds.sh reset --scene`                                                                                       | Restarts BDS, which re-imports the template.                                                                                                    |

**Real terrain:** the flat world is all plains. For biome work, prefix any
`up`/`pack`/`reset` with `TERRAIN=1`: `terrain.ts` switches the staged
template to normal terrain with the same fixed seed, so biome positions are
repeatable. Skip `--scene` there; the scene assumes the flat layers.

Why these steps are needed:

- **Every BDS restart wipes the world.** `FORCE_WORLD_COPY` re-imports the
  template on each start, so `pack` and `reset` take `--scene` to rebuild the
  scene.
- **itzg won't overwrite an installed pack with the same version.** A plain
  restart (or re-running `up` on a running stack) keeps the old `main.js`. That
  is why `pack` deletes `/data/behavior_packs/<uuid>` first. If `up` or `pack`
  warns that the installed pack differs, you are testing stale code: run
  `pack`.
- **The bridge container is a snapshot of the repo taken when it was built.**
  Editing `src/` changes nothing until you run `bds.sh bridge`.
- **`behavior-pack/scripts/main.js` is committed.** `up` and `pack` rewrite it
  from `src`. CI fails if the two are out of sync, so commit it along with your
  pack change.

## Calling tools

```sh
bun .agents/skills/local-test-world/scripts/call.ts --list      # registered tool names
bun .agents/skills/local-test-world/scripts/call.ts <tool> '<json args>' [--label name] [--timeout secs]
```

- Exit codes: `0` ok, `1` tool error or timeout, `2` bridge unreachable.
- Argument names come from the tool's `inputSchema` in
  `src/tools/core/<tool>.ts` (scan uses `src/scan/schema.ts`). Check there rather than guessing.
  `scan survey` takes 2D `bounds:{min:{x,z},max:{x,z}}`; `inspect` and
  `validate_site` take 3D bounds. `entities` takes `x`/`y`/`z`, not `location`.
- Raw game commands go through `execute_command` with `{"command":"…"}`.
- For ground truth, use `block_query op:"get"` at one spot or `op:"read"`
  with 3D bounds for a column/volume. `schematic action:"capture"` exports full states.
  `scan validate_site` always reads fresh; `inspect snapshot_id` renders historical data.
- **Built-in MCP tools:** the project `.mcp.json` points at
  `localhost:8060/mcp` with `Bearer ${MCP_BRIDGE_TOKEN}`. If Claude Code is
  started with `MCP_BRIDGE_TOKEN=e2e-token`, its own `minecraft-bedrock` tools
  drive this stack. A 401 from that server means the tokens differ.

## The test world

- **Flat layers:** bedrock at y=-64, dirt at -63 and -62, grass top at
  **y=-61**. Build from y=-60 up. Spawn is near (0, 0).
- **No player online by default:** player-scoped tools (`player`, `effects`, player-less
  `look`) report that no player is online, so pass explicit `x`/`y`/`z`. Only
  spawn chunks and ticking areas are loaded. The scene adds a ticking area over
  x -10..30, z -10..26. For anything farther, add
  `tickingarea add <x1> -64 <z1> <x2> -40 <z2> <name>` first.
- **Scene layout** (`scripts/scene.ts`):

| Feature        | Where                                                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| House          | Cobblestone floor at x 0..8, z 0..6, y=-61. Plank walls up to y=-57 with log corners. Gable of dark-oak stairs to a slab ridge at z=3, y=-53.  |
| House openings | Glass panes at x=2 and x=6 on the N (z=0) and S (z=6) walls, and at z=3 on the W (x=0) and E (x=8) walls. Door at (4, -60, 6), facing south.   |
| House interior | Crafting table (2,-60,1), chest (6,-60,1), red carpet row z=4, lantern (1,-58,1), villager at (4,-60,3).                                       |
| Pond           | Water at x 14..19, z 2..7, y -61..-62 (2 deep, on dirt). The middle x 16..17, z 4..5 is 3 deep, down to bedrock. Sand rim at x 13..20, z 1..8. |
| Hill           | Stone with a grass cap, x -8..-1, z 10..17, top at y=-56.                                                                                      |
| Tree           | Oak trunk at (10, -60..-55, 14). Leaves cover x 8..12, z 12..16, y -56..-54.                                                                   |
| Mobs           | Cows at (-4,3) and (-5,5), a sheep at (12,-4). They wander.                                                                                    |

- **Good `look` cameras** (`x/y/z` specify the eye position directly; standing eye height is feet + 1.62, or floor-block Y + 2.62):
  - Yard view: `x 15.5, y -58.4, z 15.5` looking at `(4, -58, 3)`.
  - Through the SE window: `x 6.5, y -58.4, z 8.2`, `yaw 180, pitch 10`.
  - Inside: `x 4.5, y -58.4, z 4.8`, `yaw 180, pitch 15, fov 90`.

## When it misbehaves

- `bds.sh status` shows container state and whether the pack answers.
- `bds.sh logs minecraft-bedrock` or `bds.sh logs bridge` follows the logs.
  Behavior-pack script errors show up in the BDS log
  (`CONTENT_LOG_CONSOLE_OUTPUT_ENABLED`).
- **BDS hangs after "Using an allowlist without online authentication … is not
  allowed":** the compose needs `ALLOW_LIST: "false"`. It already has it, so
  don't remove it.
- **`up` says port 8060 is taken:** the regular bridge from
  `docker-compose.yml` also publishes 8060. Stop that one first.
- **Hand-rolled compose loops in zsh:** `C="docker compose -f …"; $C ps` does
  not word-split in zsh, so the command silently fails. Use `bds.sh`, or a bash
  array `C=(docker compose -f …)` with `"${C[@]}"`.
- **Old BDS version:** BDS is always `LATEST`. Mojang only serves the current
  build, so pinned versions 404.

## Managed-player tests

Enable explicit named-player creation with `MCP_AGENT_MODE=manual` and set
`MCP_AGENT_SPAWN` to a safe loaded position, for example `(24,-60,20)`. Rebuild
the bridge with these environment variables. No players spawn on connection.

Use `agent {"action":"create","name":"Builder"}` and then pass
`agent:"Builder"` or its returned `agent_id` to every agent/player/look call.
Multiple named players can share one MCP session. Separate sessions observe
freely, but only the controlling session can mutate until it releases control.
`leave` saves supported appearance/equipment; `join` resumes; `remove` deletes.

Run `bun tests/bds/agent-player.ts` for named-player, queue, appearance, equipment,
and gameplay checks. Evidence is saved under `/tmp/mcp-named-agents`.
`agent-lifecycle.ts` restarts the disposable BDS/bridge with an explicit
`FORCE_WORLD_COPY:false` override so it tests the same world save. It also waits
through suspension and tests death drops. This suite does not need the bot.
Afterward the BDS container preserves its world on restart until recreated with
the normal compose configuration. Restore the scene with `bds.sh scene`.

The current BDS build does not reflect changed skin color/arm size through
native readback; expect `APPEARANCE_UNSUPPORTED` for those overrides. Do not
claim visual skin verification from the block renderer or an idle network bot.
Unsupported equipment metadata prevents suspension and leaves the player alive.

`agent-dimensions.ts` requires the optional network client for cross-dimension
entity targeting: `docker compose -f docker-compose.bds-e2e.yml up -d --build bot`.
Stop the bot and remove test agents before no-player regression suites.

## Teardown

```sh
.agents/skills/local-test-world/scripts/bds.sh down   # containers, world volume, .bds-e2e/
```

Leave the stack up while more testing is likely, and tell the user it is still
running and how to stop it.

## Jev combat experiments

For protection/hunt comparisons, use
[jev-combat-evaluation](../jev-combat-evaluation/SKILL.md) for experiment design,
measurement definitions and the existing sequential batch runner. Run one native
fixture at a time in this shared world; measurement runs omit combat rendering.
