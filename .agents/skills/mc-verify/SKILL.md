---
name: mc-verify
description: Cheaply verify block state and command results with the minecraft-bedrock MCP tools. Use whenever you need to confirm a block was placed, confirm its orientation/state, find a build ceiling, check terrain, or visually check a finished build.
---

# mc-verify

## Confirm a block AND its state — non-destructively (preferred)

Use `block_query {"op":"get","x":X,"y":Y,"z":Z}` for exact loaded block IDs and states. For assertions in a command batch, use `testforblock` with the **complete** state set:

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

Read back the block before and after. Raw command `successCount` counts successful command results, not changed blocks; it cannot establish a filled volume.

- **This deletes the block. A wide scope deletes a whole build** — iteration-1 lost a finished house this way. Checkpoint first (`structure save`, see `mc-detail`) or probe one block at a time and immediately restore.
- `fill … replace <same block>` is a no-op and returns "0 blocks filled" even when the block IS there — so it's an unreliable presence test when the target may already match. Use `testforblock` instead.
- `execute_command` preserves native `successCount`; zero is a tool error and may mean a failed condition or no-op. Exact `block_query` reads and `testforblock` make assertions clearer than conditional chat.

## See the build (visual check)

`scan` with `action:"inspect"` and inclusive 3D `bounds:{min:{x,y,z},max:{x,y,z}}` returns PNG renders by default:

- `render.views` (up to 4, all from one read): `iso` (3D, camera SE) / `iso_sw|iso_ne|iso_nw`, `top` (roof), `north|south|east|west` (orthographic facade).
- `render.cut_y: <floor-block Y + 2>` removes everything above that level. Use `render.format:"text"` for compact facts or `"plans"` for ASCII plans. Unread cells are magenta in images and `!` in plans; never infer an opening from them.
- Axis labels on `top`/elevations are world coordinates — read a defect's position straight off the image, then confirm the exact block with `testforblock`.
- Reuse `snapshot_id` with a different `render` to obtain another view without reading again. Snapshots expire quickly and describe the capture interval, not the current world. For builds over 32,768 cells, inspect bounded sections; sampling stride is always one.
- `scan action:"survey"` with 2D bounds gives a surface map (up to 4,096 columns), candidate IDs and optional footprint suggestions. Candidate bounds are heuristic surface extents, not verified building boundaries. Use fresh `validate_site` for build clearance and support.
- **`look`** is the first-person counterpart: stand the camera where a player will be (`x y z` = eye position, floor Y + 2.62) and aim with `yaw`/`pitch` or `look_at_*`. Use it to check a room from inside, what's visible through a window (rays pass through glass), or whether a doorway/stair is visually obvious. The text names the block under the crosshair with its coordinates, and lists mobs in view and those hidden behind blocks.

## Verify a staircase is walkable (geometry)

Facing-correct ≠ climbable. Check the geometry, not just the state:

- Read back every step position with `block_query op:"read"` and exact 3D bounds; `data.result.cells` groups non-air blocks by full states and positions. Check both positions and stair orientation.
- Assert each consecutive pair: `ΔY == +1` and horizontally **orthogonally adjacent** (Manhattan distance 1, not diagonal). Any `ΔY == 2` is a jump → fail.
- Confirm the cell **two blocks above each step is loaded air** so the player isn't blocked climbing. Exported `cells` omit air: an absent position is air only inside the requested bounds, with no `palette` filter and complete coverage. Otherwise use `block_query op:"get"` at that position. Unloaded cells (`loaded:false`, `block:null`) are unknown, not empty.
- A full-block landing sits at the same block Y as the preceding stair: both walking surfaces reach Y+1. Trace stair half-heights and landing/slab surfaces; no consecutive rise may exceed 0.5 blocks. Do not put a full-block landing at stair Y+1.

A staircase that passes `testforblock` for facing but fails any of these is still a fail.

## Find the build ceiling

The scan API currently supports the Overworld (-64..319). Check the target dimension and planned bounds before a tall build; do not place test blocks merely to discover this limit.

## Confirm a fill/carve worked

Typed `blocks fill_area` reports the native affected count; `keep` and `outline` intentionally affect fewer cells than a full box. Raw `/fill` returns `successCount`, not changed-block volume. Zero can mean an already-correct area or failed condition: inspect the message and verify exact blocks before loading chunks or retrying. Reconcile `outcome:"unknown"` mutations before replay.

## Terrain / surface height

Use `survey` for an area and `validate_site` for an exact proposed envelope. `blocks get_top_solid_block <x> <z>` is a narrow follow-up when a single surface height is unresolved; an unloaded result is not proof of empty terrain.

## Reliable signals summary

- `testforblock` w/ full state → real, non-destructive block+state match. **Primary check.**
- `blocks set_block` → typed edit receipt; verify consequential edits with exact reads.
- Raw `/fill` → native command success/failure; `successCount` is not volume.
- `fill … air replace` → destructive; deletes what it finds; checkpoint first.
- `scan` images → shape, layout, openings and "does it look right" at a glance; they don't show orientation.
- `block_query get` → exact block id + every state for a loaded block, non-destructive (use it to find the right state string for `testforblock`). `loaded:false` means unknown; load the chunk before judging its contents.
- `execute_command` → inspect `isError`, native `successCount`, and explicit outcome/retryability. A timeout after dispatch does not prove that nothing changed.
