---
name: mc-verify
description: Cheaply verify block state and command results with the minecraft-bedrock MCP tools. Use whenever you need to confirm a block was placed, confirm its orientation/state, find a build ceiling, or check terrain — instead of the expensive query_block_data.
---

# mc-verify

## Never use `blocks query_block_data` for verification

It returns ~60k tokens per call. It also returns only the **base block id — no states**. Use the cheap methods below.

## Confirm a block AND its state — non-destructively (preferred)

`testforblock` with the **complete** state set:

```
testforblock <x> <y> <z> <block_id> ["state"=v,"state2"=v2,...]
```

- A match means the block AND every listed state is correct. No match → "did not match expected block state".
- **You must list every state property.** A partial state set always fails even when the block is right (Bedrock requires the full set).
- This is non-destructive — nothing is removed. It is the right tool for verifying detailing (stair facing, door bits, log axis, slab half). See `mc-detail` / its `references/bedrock-states.md` for exact state strings.
- Add a mismatch control: test the same block with a *wrong* state value and confirm it fails — that proves the probe actually discriminates state, not just presence.
- A linked-block functional check: set `open_bit=true` on a door's lower half and `testforblock` the upper — it should report open too (proves a real two-tall door).

## Destructive presence probe (fallback only)

If you genuinely cannot form the full state string:

```
fill <x> <y> <z> <x> <y> <z> air replace <block_id>
```

"1 blocks filled" → it was there (now **deleted** — restore it). "0 blocks filled" → not there.

- **This deletes the block. A wide scope deletes a whole build** — iteration-1 lost a finished house this way. Checkpoint first (`structure save`, see `mc-detail`) or probe one block at a time and immediately restore.
- `fill … replace <same block>` is a no-op and returns "0 blocks filled" even when the block IS there — so it's an unreliable presence test when the target may already match. Use `testforblock` instead.
- The bare `execute if block … run say MATCH` form is weak: `say` produces no status, so the wrapper just reports "Command executed successfully" and you can't read the branch result. `testforblock` *does* return a real pass/fail through `execute_command` — prefer it.

## Verify a staircase is walkable (geometry)

Facing-correct ≠ climbable. Check the geometry, not just the state:

- Read back every step position. `scan probe` is fine here — you only need *where* the stair blocks are, and base-id-only doesn't matter for geometry.
- Assert each consecutive pair: `ΔY == +1` and horizontally **orthogonally adjacent** (Manhattan distance 1, not diagonal). Any `ΔY == 2` is a jump → fail.
- Confirm the cell **two blocks above each step is air** (step + head room) so the player isn't blocked climbing.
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
- `scan` / `query_block_data` → base id only, never states; avoid query (token bomb).
- `execute_command` running `fill`/`setblock`/`summon`/`execute if … run say` → generic "success" is meaningless; ignore it. But `testforblock` (and `list`) return a real pass/fail through `execute_command` — those you can trust.
