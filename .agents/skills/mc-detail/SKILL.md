---
name: mc-detail
description: Add architectural detailing and correctly-oriented blocks (stairs, logs, slabs, doors, trapdoors, panes, redstone) to builds with the minecraft-bedrock MCP tools. Use whenever a build needs block states — facing stairs, axis-aligned logs, top/bottom slabs, hinged doors, gabled roofs, window grids, trim — or whenever a structure needs more than a single flat material. Pairs with mc-build (shell) and mc-verify (checks).
---

# mc-detail

Detailing layer for the `minecraft-bedrock` MCP server. Read existing block states with `block_query get` or `block_query op:"read"` and exact bounds; author new states through typed `schematic` fields or Bedrock command syntax. Build the shell with `mc-build` first; this skill adds the oriented/detail pass on top.

**Look up every id and state in [`references/bedrock-states.md`](references/bedrock-states.md) before building.** It has the canonical encodings, the id quirks that fail otherwise, and the verification recipe. Do **not** use the `minecraft_wiki` tool for state tables — it truncates Bedrock metadata and wasted a pass every time it was tried.

## Critical facts

- **Use the state format supported by the tool.** For `schematic`, keep plain block ids in `block`/`palette` and supply region `states` or the parallel `paletteStates` array. Example region: `{"x":0,"y":64,"z":0,"block":"minecraft:oak_stairs","states":{"weirdo_direction":2,"upside_down_bit":false}}`. Inline command-state strings belong in `execute_command` or `batch` commands; typed `blocks`, `schematic`, and `build_shape` block-id/material fields do not parse them.
- **For raw commands, use Bedrock syntax, not Java.** `minecraft:oak_stairs["weirdo_direction"=2,"upside_down_bit"=false]`, never `oak_stairs[facing=north]` and never numeric data values (`… trapdoor 0` fails). See the reference.
- **Id traps:** oak door is `wooden_door` (not `oak_door`); oak trapdoor is `trapdoor` (not `wooden_trapdoor`). These fail outright. Reference has the full table — check it.
- **Raw door commands auto-complete.** A raw `setblock` of the LOWER `wooden_door` generates the upper half; explicitly commanding an upper half can fail. For `schematic action:"capture"` → typed `schematic` copies, retain both exported halves and their states. Verify both halves after placement.
- **Doors/trapdoors auto-assign a state on placement** that may not match what you intended. Place, verify, and if it mismatches, clear and re-place with a fully explicit state, then re-verify. On doors, note that `minecraft:cardinal_direction` is rotated 90° from the passage axis the closed door blocks — use the `direction` table in `references/bedrock-states.md` rather than guessing from the cardinal name.
- **Copy every state-bearing export field.** `schematic action:"capture"` with inclusive 3D `bounds:{min:{x,y,z},max:{x,y,z}}` exports `palette`, `paletteStates`, `size`, `voxels`, `origin`, and `air_mode` in `data.result`. Pass all of these to `schematic`; the same block id can occur at several palette indices with different states. Alternatively, use exported `regions` with each region's `states`, plus `origin` and `air_mode`. Exported regions are relative to `origin`, so changing `origin` moves either representation consistently. Preserve the complete export when passing it directly; `schematic` prefers `regions` when both forms are present. Images show shape; `block_query get` and `block_query read` cells verify exact states. `clone` / `structure load` are also options for copying (see `mc-build`).
- **Distinguish known air from skipped cells.** In voxel palettes, `""`/`"skip"` always preserve existing blocks. Air ids preserve blocks by default for compatibility; `air_mode:"place"` clears known air. Scans export `air_mode:"place"` so empty interiors copy correctly, while unloaded or filtered cells remain skip. Region air entries explicitly clear their boxes. Use `batch` air commands for direct deletions as well.
- **No undo exists.** The only rollback is a Bedrock structure snapshot (see Checkpoint).

## Procedure

1. **Separate the layers.** Shell/massing → `mc-build` primitives (single material, fast fills). Detail → this pass. `build_shape` with `shape:"cube"` can't produce mixed states (one material, one state per volume).
2. **Resolve ids + states from the reference**, not the wiki. Record a typed state map for each orientation; use Bedrock state strings when issuing raw commands.
3. **Load the chunks without commandeering the connected player.** The `schematic`/`batch`/`blocks` tools auto-load via a ticking area, and you can add a `tickingarea` explicitly — prefer this. Raw `execute_command` may reject a stateful `setblock` with "Cannot place block outside of the world" when the chunk isn't active; use typed `schematic` states with its automatic chunk loading, or load the area before raw commands. Only stage a real player (see `mc-build`) if you actually need eyes on it — never in a shared/multi-agent world.
4. **Checkpoint** (see below) — before each detail pass, because there is no undo.
5. **Apply detail with the right tool:**
   - **Long uniform oriented runs** (an eave of stairs all facing one way, a `pillar_axis=y` log column): `schematic` `regions` form — one box with a `states` map per run, optimized into fills.
   - **Mixed-state fields** (window grid, trim band, checker): `schematic` `palette` plus `paletteStates` form; each orientation needs its own index. Put `"skip"` at every cell you are NOT touching so the shell shows through.
   - **Per-block unique orientation** (spiral staircase, redstone lines): `batch` raw `setblock x y z <block["state"=v]>` — ≤1000/call. Coordinates are read positionally, so the bracketed state never interferes with chunk-load bounds.
   - **Linked blocks:** for raw door commands, place the lower half and verify the generated upper half. For typed schematic copies, preserve both scanned halves. Check both state and linked behavior; do not assume every paired block behaves like a door.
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

- **No walking-surface rise above 0.5.** Judge the surface the feet touch, not block Ys: a stair at Y is Y+0.5 on its low half and Y+1 on its high half; a full block (landing, floor) at Y is Y+1; a bottom slab at Y is Y+0.5. Every move along the path — including stair → landing and stair → floor — may rise at most 0.5. Stair-to-stair at +1 Y satisfies this; **a full block at +1 Y next to a stair does not** (it is a 1-block rise that needs a jump). So a full-block landing or floor sits at the **same Y** as the stair it follows, and the next flight starts at +1 Y from the landing.
- **Be horizontally contiguous.** Each step is orthogonally adjacent (a shared face, not diagonal) to the next, so the player walks straight onto it.
- **≥2 blocks of clear air above every step** (the step block + head room). For a spiral, the step that sits directly above another is `≥` the player's height apart anyway; still confirm nothing (wall, the next flight, a roof) intrudes into that headroom.
- **Facing follows travel.** Each stair's low side points the way you came from so you step _up_ onto it; on a spiral the facing rotates with the wind (see the reference's `weirdo_direction` table).
- **Spiral specifics:** keep the centre column open as a newel, walk the perimeter cells one at a time, and make the top step land flush with the exit: a full-block exit/landing at the **same Y** as the top stair (or a bottom trapdoor/slab at +1 Y) — never a full block at +1 Y, and not a final 2-block scramble.

Verify it as geometry, not just state: read back every block on the walking path (floor → treads → landings → floor), convert each to its surface height with the rule above, and confirm no consecutive rise exceeds 0.5, each step is orthogonally adjacent to the next, and the two cells above every standing surface are air. Stair blocks at `ΔY=+1` can still hide a stair → full-block jump at a landing; only the surface-height trace catches it. A run that passes `testforblock` for facing but fails this is still a fail.

## Worked pattern: gabled roof

1. Reference → stairs `weirdo_direction` (0–3) + `upside_down_bit`; slab `minecraft:vertical_half`.
2. Each slope is a uniform run → `schematic` `regions`, one box per stepped course. Opposite `weirdo_direction` per slope (e.g. 2 vs 3) so backs face the ridge.
3. Ridge → one `regions` box of `minecraft:<wood>_slab["minecraft:vertical_half"="bottom"]`.
4. Gable infill → `palette` form with `"skip"` outside the triangle so it doesn't box in the shell.
5. Verify a sample of each part with full-state `testforblock` (non-destructive).

## Anti-patterns

- Don't use `minecraft_wiki` for state tables — truncated; use the reference.
- Don't issue a raw `setblock` for an isolated upper door half; preserve both halves when copying through typed `schematic`.
- Don't verify detailing with the destructive `fill … air replace` probe unscoped — it wiped a build. Use `testforblock`.
- Don't ship a staircase you only state-verified — confirm it's walkable (surface rise ≤0.5 everywhere including landings, adjacent, headroom). Correct facing on un-climbable steps is still broken.
- Don't put a full-block landing or floor one Y above the last stair — stair high side (Y+1) to block top (Y+2) is a jump. Landing goes at the stair's own Y.
- Don't judge orientation from `scan` images — check it with `testforblock` or `block_query get`.
- Don't drop `paletteStates` or `air_mode` from a schematic capture: doing so loses orientations or preserves destination blocks where the source had air.
- Don't commandeer the shared player just to load chunks — use a `tickingarea` / the `blocks` tool path.
- Don't run a detail pass without a `structure save` checkpoint.
