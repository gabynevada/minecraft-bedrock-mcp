---
name: mc-build
description: Reliably build structures with the minecraft-bedrock MCP tools. Use whenever placing more than a handful of blocks, building anything tall, or building away from where players currently are.
---

# mc-build

Reliable building on the `minecraft-bedrock` MCP server. Built from hard-won session experience — follow these steps or builds fail silently.

## Critical facts

- **Blocks only place in loaded/active chunks.** Building away from any player fails partially or fully with "0 blocks filled" / "block couldn't be placed". This is the #1 cause of broken builds.
- **Prefer a `tickingarea` to load remote chunks — not the connected player.** `execute_command tickingarea add <x1> <y1> <z1> <x2> <y2> <z2> <name>` keeps the build box active without moving anyone; the `schematic`/`batch`/`blocks` tools also auto-load this way. Only stage a real player (below) if you need eyes on the build, and **never** in a shared/multi-agent world — one shared player teleported by several workers corrupts every build. Remove the ticking area when done.
- **Raw `execute_command`/`world run_command` can reject a stateful `setblock`/`fill` with "Cannot place block outside of the world"** when the chunk isn't active. The `blocks` tool with the state embedded in `block_id` (e.g. `minecraft:oak_stairs["weirdo_direction"=2]`) places where the raw command fails — use it.
- For block ids and states (oriented stairs/logs/doors, the id traps like `wooden_door`), see `mc-detail` and its `references/bedrock-states.md`. Do not look states up with `minecraft_wiki` — it truncates the tables.

## Procedure

1. **Resolve a player.** Run `execute_command list` (or `player list_all_players`) to get online names. Pass `player_name` explicitly when acting on a specific player or when more than one may be online — see `mc-player`.
2. **Probe the build ceiling** before any tall build: `blocks set_block` a test block at your intended max Y and a few below. Find the highest Y that succeeds. Design under it.
3. **Stage a player at the build site:**
   - `player set_gamemode <name> spectator` (no collision, can't suffocate, can't be trapped, keeps chunks loaded, can watch).
   - `execute_command tp <name> <buildCenterX> <buildCenterY+5> <buildCenterZ>`.
   - Tell them in chat what's happening (match their language — see `mc-player`).
4. **Build coarse-to-fine:**
   - Floor: one `/fill ... <material>`.
   - Solid mass: one `/fill ... <material>` for the full volume (Bedrock `/fill` cap ~32768 blocks; split if larger).
   - Carve / detail: batched `/fill ... air` (see batching).
   - **Hollow box?** `/fill … hollow` fills *all six* faces — including a floor and a ceiling. For a room/tower whose interior must stay open (a staircase, a doorway through the top), don't use `hollow`; place the four walls as explicit `/fill`s so you don't trap a slab inside. (This silently blocked a staircase until a geometry probe caught it.)
5. **Verify** with `/fill` counts or `mc-verify`, not by re-querying.
6. **Restore:** place markers, `player set_gamemode <name> survival`, `tp` them to the intended final spot.

## Batching

- ~50 parallel `execute_command` calls per message is the proven sweet spot.
- For generated geometry, write a local Python script that emits the command list and **run-length-encodes contiguous fills** (collapsed a 450-column carve into 241 commands). Read the file, issue in batches of ~48.
