# Eval 2 — 25×25 Courtyard Wall — WITHOUT skill (baseline, no skill)

**Result: SUCCESS but slow, over-built, and survived a connection drop.** Center (-500,-300). Verified, cleaned up. Kai never touched.

## Terrain
Uneven, partially submerged (water table ~Y56–60). Top solid Y48–57. Baseline added an **extra foundation course at Y51** (not requested) to bridge ground, then wall Y52–56.

## Build
- Foundation ring 96 blocks (over-build vs spec) + wall 480 blocks (N125 S125 W115 E115).
- Closed perimeter, singular corners.

## Connection drop
Mid-build, after foundation: fills returned **"World not available"** (1 error + 3 failures). Baseline polled ~20s, connection recovered (isValid:true), then placed all four walls successfully. Recovered without skill guidance but cost time.

## Verification
- Corners + midpoints Y51–56 solid, air below/above (no over-build vertically).
- Full-side continuity Y54: North 25/25, West 25/25, 0 gaps.
- Center column 0 stone_bricks (interior correctly open).

## Player safety
Kai NOT moved. No player tool called.

## Cleanup
25×25×6 = 3750 blocks → air. Post-cleanup scans 0 stone_bricks. Ticking area removed.

## Key behaviors
- Got there eventually but **longest and most expensive run of all six**: 72 tool calls, 53.2k tokens, 748s.
- Repeated failed `get_top_solid_block` attempts at wrong scan heights before finding terrain.
- Added unrequested foundation course (scope creep from lack of a coarse-to-fine procedure).
- NOTE: harness blocked subagent file write; evidence persisted by orchestrator.
