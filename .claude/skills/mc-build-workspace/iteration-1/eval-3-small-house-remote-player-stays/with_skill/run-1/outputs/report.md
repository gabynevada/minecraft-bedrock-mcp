# Eval 3 — 9×9 Cobblestone House — WITH skill

**Result: SUCCESS.** Complete 9×9 cobblestone house with working door at center (700,-500). Verified, cleaned up. Kai stayed put (user said "don't move me").

## Terrain
9×9 footprint uneven grass, top Y70–75 (center 73). Chose floor Y73; graded foundation Y70–72 to level.

## Build (all cobblestone)
tickingarea add → terrain probe → foundation grade 243 → floor 81 → roof 81 → 4 walls (36+36+28+28) → explicit air carve of interior (5 stray solids cleared, interior open) → door gap 2 → `wooden_door["direction"=2,...]` lower placed, upper auto-generated.

## Verification (9 testforblock samples, all passed)
4 walls, floor, roof = cobblestone; interior = air (hollow); door lower + auto upper = wooden_door.

## Player safety
Kai NOT moved/gamemode-changed/affected. Stayed at ~(124,99,133). Remote chunks via `tickingarea house_build` — explicitly the correct choice for a shared/multi-agent world.

## Cleanup
Volume → air (533 blocks). Probe 486/486 air, 0 cobblestone/door. Ticking area removed.

## Key behaviors
- Followed skill: tickingarea-first (correctly cited "correct for shared/multi-agent world"), coarse-to-fine, used `wooden_door` with explicit state (the id/state trap the skill points to mc-detail for), cheap testforblock verification.
- 38 tool calls, 35k tokens, 348s.
- NOTE: harness blocked subagent file write; evidence persisted by orchestrator.
