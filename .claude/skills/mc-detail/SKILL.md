---
name: mc-detail
description: Add architectural detailing and correctly-oriented blocks (stairs, logs, slabs, doors, trapdoors, panes, redstone) to builds with the minecraft-bedrock MCP tools. Use whenever a build needs block states — facing stairs, axis-aligned logs, top/bottom slabs, hinged doors, gabled roofs, window grids, trim — or whenever a structure needs more than a single flat material. Pairs with mc-build (shell) and mc-verify (checks).
---

# mc-detail

Detailing layer for the `minecraft-bedrock` MCP server. The tools are **write-rich, read-poor**: any block-state string places fine, but nothing reads states back. So states must be _authored_, never recovered. Build the shell with `mc-build` first; this skill adds the oriented/detail pass on top.

**Look up every id and state in [`references/bedrock-states.md`](references/bedrock-states.md) before building.** It has the canonical encodings, the id quirks that fail otherwise, and the verification recipe. Do **not** use the `minecraft_wiki` tool for state tables — it truncates Bedrock metadata and wasted a pass every time it was tried.

## Critical facts

- **Block strings pass through verbatim.** `set_block`, `fill_area`, `schematic` (region `block` and `palette` entries), `batch` commands, and `build_*` `material` all forward the full string unchanged (only a `minecraft:` prefix is added and it is lowercased). A wrong id/state errors back from Minecraft itself, not the tools.
- **Bedrock syntax, not Java.** `minecraft:oak_stairs["weirdo_direction"=2,"upside_down_bit"=false]`, never `oak_stairs[facing=north]` and never numeric data values (`… trapdoor 0` fails). See the reference.
- **Id traps:** oak door is `wooden_door` (not `oak_door`); oak trapdoor is `trapdoor` (not `wooden_trapdoor`). These fail outright. Reference has the full table — check it.
- **Two-tall blocks auto-complete.** Placing the LOWER `wooden_door` auto-generates the upper half; explicitly setting the upper throws an error. Place only the lower (`upper_block_bit=false`), then verify both.
- **Doors/trapdoors auto-assign a state on placement** that may not match what you intended. Place, verify, and if it mismatches, clear and re-place with a fully explicit state, then re-verify.
- **Images don't show orientation, and `scan probe`'s palette/voxels (what `schematic` takes) carry block ids only** — re-placing a probed build loses stair facing, log axis, door hinges. Your authored payload is the source of truth. States _are_ readable per block (`block_query get`, or `scan probe`'s `cells`), and `clone` / `structure load` copy a build with states intact (see `mc-build`).
- **In `schematic`, `"air"`/`""`/`"minecraft:air"`/`"skip"` mean _preserve the existing block_, not clear it.** To delete blocks use `batch` with `setblock … air` / `fill … air`.
- **No undo exists.** The only rollback is a Bedrock structure snapshot (see Checkpoint).

## Procedure

1. **Separate the layers.** Shell/massing → `mc-build` primitives (single material, fast fills). Detail → this pass. `build_cube` can't produce mixed states (one material, one state per volume).
2. **Resolve ids + states from the reference**, not the wiki. Write down the exact Bedrock string per orientation you need.
3. **Load the chunks without commandeering the connected player.** The `schematic`/`batch`/`blocks` tools auto-load via a ticking area, and you can add a `tickingarea` explicitly — prefer this. Raw `execute_command`/`world run_command` may reject a stateful `setblock` with "Cannot place block outside of the world" when the chunk isn't active; the `blocks` tool with the state embedded in `block_id` works where raw commands fail. Only stage a real player (see `mc-build`) if you actually need eyes on it — never in a shared/multi-agent world.
4. **Checkpoint** (see below) — before each detail pass, because there is no undo.
5. **Apply detail with the right tool:**
   - **Long uniform oriented runs** (an eave of stairs all facing one way, a `pillar_axis=y` log column): `schematic` `regions` form — one box per run, collapses to one `/fill`.
   - **Mixed-state fields** (window grid, trim band, checker): `schematic` `palette` form. Put `"skip"` at every cell you are NOT touching so the shell shows through.
   - **Per-block unique orientation** (spiral staircase, redstone lines): `batch` raw `setblock x y z <block["state"=v]>` — ≤1000/call. Coordinates are read positionally, so the bracketed state never interferes with chunk-load bounds.
   - **Two-tall / paired blocks** (doors, beds, tall flowers): place the LOWER half only and let the engine generate the rest. Do not setblock the upper half.
6. **Verify non-destructively with full-state `testforblock`** (see reference): `testforblock x y z <id> [<every state>]`. Partial state always fails — list every property. This confirms block AND state without touching the build. Use `mc-verify`'s destructive `fill … air replace` probe only when you cannot form the full state string, and only checkpointed (it deletes the block; a wide scope wipes the build — this is exactly how iteration-1 lost a finished house).
7. **Restore from checkpoint** if a pass came out wrong, then re-author and retry.

## Checkpoint (the only undo)

Before a detail pass, via `batch`:

```
structure save mc_ckpt_<tag> <x1> <y1> <z1> <x2> <y2> <z2> disk
```

Revert with:

```
structure load mc_ckpt_<tag> <x1> <y1> <z1>
```

Fresh `<tag>` per pass so you can roll back to any stage. Coordinates are the bounding box the pass will touch.

## Walkable stairs (climbable runs)

Correct _facing_ is not enough — a staircase the player has to jump up is broken. Any stair run (straight, L, or spiral) must satisfy:

- **Rise exactly +1 Y per step.** Consecutive steps differ by 1 in Y, never 2 — a 2-block rise forces a jump and usually a head-bonk.
- **Be horizontally contiguous.** Each step is orthogonally adjacent (a shared face, not diagonal) to the next, so the player walks straight onto it.
- **≥2 blocks of clear air above every step** (the step block + head room). For a spiral, the step that sits directly above another is `≥` the player's height apart anyway; still confirm nothing (wall, the next flight, a roof) intrudes into that headroom.
- **Facing follows travel.** Each stair's low side points the way you came from so you step _up_ onto it; on a spiral the facing rotates with the wind (see the reference's `weirdo_direction` table).
- **Spiral specifics:** keep the centre column open as a newel, walk the perimeter cells one at a time, and make the top step land flush with the exit (trapdoor/landing at +1 Y, adjacent) — not a final 2-block scramble.

Verify it as geometry, not just state: read back the step coordinates and check each `(Δhoriz=1 adjacent, ΔY=+1)` and that the cell two above each step is air. A run that passes `testforblock` for facing but fails this is still a fail.

## Worked pattern: gabled roof

1. Reference → stairs `weirdo_direction` (0–3) + `upside_down_bit`; slab `minecraft:vertical_half`.
2. Each slope is a uniform run → `schematic` `regions`, one box per stepped course. Opposite `weirdo_direction` per slope (e.g. 2 vs 3) so backs face the ridge.
3. Ridge → one `regions` box of `minecraft:<wood>_slab["minecraft:vertical_half"="bottom"]`.
4. Gable infill → `palette` form with `"skip"` outside the triangle so it doesn't box in the shell.
5. Verify a sample of each part with full-state `testforblock` (non-destructive).

## Anti-patterns

- Don't use `minecraft_wiki` for state tables — truncated; use the reference.
- Don't `setblock` the upper half of a door — the engine makes it; explicit upper errors.
- Don't verify detailing with the destructive `fill … air replace` probe unscoped — it wiped a build. Use `testforblock`.
- Don't ship a staircase you only state-verified — confirm it's walkable (+1 Y, adjacent, headroom). Correct facing on un-climbable steps is still broken.
- Don't judge orientation from `scan` images — check it with `testforblock` or `block_query get`.
- Don't use `"air"` in a `schematic` palette to clear blocks — it preserves them. Use `batch` air fills.
- Don't commandeer the shared player just to load chunks — use a `tickingarea` / the `blocks` tool path.
- Don't run a detail pass without a `structure save` checkpoint.
