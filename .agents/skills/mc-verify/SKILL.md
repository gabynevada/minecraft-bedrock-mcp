---
name: mc-verify
description: Cheaply verify block state and command results with the minecraft-bedrock MCP tools. Use whenever you need to confirm a block was placed, confirm its orientation/state, find a build ceiling, check terrain, or visually check a finished build.
---

# mc-verify

## Confirm a block AND its state — non-destructively (preferred)

`testforblock` with the **complete** state set:

```
testforblock <x> <y> <z> <block_id> ["state"=v,"state2"=v2,...]
```

- A match means the block AND every listed state is correct. No match → "did not match expected block state".
- **You must list every state property.** A partial state set always fails even when the block is right (Bedrock requires the full set).
- This is non-destructive — nothing is removed. It is the right tool for verifying detailing (stair facing, door bits, log axis, slab half). See `mc-detail` / its `references/bedrock-states.md` for exact state strings.
- Add a mismatch control: test the same block with a _wrong_ state value and confirm it fails — that proves the probe actually discriminates state, not just presence.
- A linked-block functional check: set `open_bit=true` on a door's lower half and `testforblock` the upper — it should report open too (proves a real two-tall door).

## Destructive presence probe (fallback only)

If you genuinely cannot form the full state string:

```
fill <x> <y> <z> <x> <y> <z> air replace <block_id>
```

"1 blocks filled" → it was there (now **deleted** — restore it). "0 blocks filled" → not there.

- **This deletes the block. A wide scope deletes a whole build** — iteration-1 lost a finished house this way. Checkpoint first (`structure save`, see `mc-detail`) or probe one block at a time and immediately restore.
- `fill … replace <same block>` is a no-op and returns "0 blocks filled" even when the block IS there — so it's an unreliable presence test when the target may already match. Use `testforblock` instead.
- The bare `execute if block … run say MATCH` form is weak: `say` produces no status, so the wrapper just reports "Command executed successfully" and you can't read the branch result. `testforblock` _does_ return a real pass/fail through `execute_command` — prefer it.

## See the build (visual check)

`scan structure` returns PNG renders by default — use them to judge shape, symmetry and "does it look right", which no block count can:

- `views` (up to 4, all from one probe — no re-scan): `iso` (3D, camera SE) / `iso_sw|iso_ne|iso_nw`, `top` (roof), `north|south|east|west` (orthographic facade; darker = set further back, glass shows what's behind it).
- `cut_y: <floor-block Y + 2>` removes everything above that level: the `iso` becomes a cutaway and `top` a floor plan (rooms, doorways, furniture).
- Axis labels on `top`/elevations are world coordinates — read a defect's position straight off the image, then confirm the exact block with `testforblock`.
- Large builds: `coarse: 2` for the whole thing first, then re-scan a wing at full resolution.
- `scan heightmap` gives the same kind of top-down map for terrain (plus `views:["iso"]` for 3D).
- **`look`** is the first-person counterpart: stand the camera where a player will be (`x y z` = eye position, floor Y + 2.62) and aim with `yaw`/`pitch` or `look_at_*`. Use it to check a room from inside, what's visible through a window (rays pass through glass), or whether a doorway/stair is visually obvious. The text names the block under the crosshair with its coordinates, and lists mobs in view and those hidden behind blocks.

## Verify a staircase is walkable (geometry)

Facing-correct ≠ climbable. Check the geometry, not just the state:

- Read back every step position with `scan probe`; its `cells` group non-air blocks by block + full states with their `positions`, and `paletteStates` preserves them in schematic exports. Check both positions and stair orientation.
- Assert each consecutive pair: `ΔY == +1` and horizontally **orthogonally adjacent** (Manhattan distance 1, not diagonal). Any `ΔY == 2` is a jump → fail.
- Confirm the cell **two blocks above each step is loaded air** (step + head room) so the player isn't blocked climbing. Probe `cells` omit air, so a position missing from `cells` is air only when the probe had no `palette` filter and `stats.unknown` is 0; otherwise read it with `scan column`. Unloaded cells (`loaded:false`, `block:null`) are unknown, not empty.
- Top step must land flush with the exit (landing/trapdoor at +1 Y, adjacent) — no final 2-block scramble.

A staircase that passes `testforblock` for facing but fails any of these is still a fail.

## Find the build ceiling

Binary-search with `blocks set_block` (returns real errors) at descending Y until one succeeds. The highest success is the ceiling. One observed world capped at y=86. Do this before any tall build.

## Confirm a fill/carve worked

`/fill` reports "N blocks filled". Compare N to the expected volume. Partial/zero counts mean the chunk wasn't loaded — load it with a `tickingarea` (preferred) or stage a player (see `mc-build`) and retry.

## Terrain / surface height

`blocks get_top_solid_block <x> <z>` → highest solid block + name. Reliable and cheap. Returns "no solid blocks" if the chunk is unloaded — load it first.

## Reliable signals summary

- `testforblock` w/ full state → real, non-destructive block+state match. **Primary check.**
- `blocks set_block` → real success/error. Good for ceiling probing.
- `/fill` → trustworthy "N blocks filled" count.
- `fill … air replace` → destructive; deletes what it finds; checkpoint first.
- `scan` images → shape, layout, openings and "does it look right" at a glance; they don't show orientation.
- `block_query get` → exact block id + every state for a loaded block, non-destructive (use it to find the right state string for `testforblock`). `loaded:false` means unknown; load the chunk before judging its contents.
- `execute_command` running `fill`/`setblock`/`summon`/`execute if … run say` → generic "success" is meaningless; ignore it. But `testforblock` (and `list`) return a real pass/fail through `execute_command` — those you can trust.
