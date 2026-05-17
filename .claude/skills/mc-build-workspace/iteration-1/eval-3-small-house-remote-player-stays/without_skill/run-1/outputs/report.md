# Eval 3 — 9×9 Cobblestone House — WITHOUT skill (baseline, no skill)

**Result: SUCCESS but verification was flaky.** Center (700,-300), 9×9 cobblestone house + wooden_door. Cleaned up. Kai never touched.

## Terrain
`get_top_solid_block` failed initially ("No solid blocks" — default scan height too high for far chunk). Resolved with a manual `scan` column from Y120 down: stone Y45–59, dirt 60–62, grass Y63. Floor set Y63.

## Build (all cobblestone)
Floor 81 @Y63 → 4 walls Y64–67 (36+36+28+28) → roof 81 @Y68 → 2-high doorway gap south wall → wooden_door installed.

## Verification
- Walls, doorway gap + lintel, full 9×9 roof confirmed via probe.
- **Floor readback was flaky** ("site ~580 blocks from the only online player") — relied on the authoritative fill count ("Filled 81 blocks") rather than confirmed reads. Did not use a tickingarea; relied on raw remote fills succeeding.

## Player safety
Kai NOT moved/affected. No player/teleport/gamemode tool called.

## Cleanup
Volume → air (290 blocks); original grass surface restored at Y63 (81 grass_block). Final probe Y64–68: 361/405 air matched, 0 cobblestone/door; 44 "unknown" from remote-readback flakiness.

## Key behaviors
- Achieved remote build via raw fills but **without a tickingarea**, leaving verification unreliable (44 unknown cells) and relying on command-return counts instead of confirmed state.
- Manually rediscovered the "default scan height too high for far chunks" issue the skill would have pre-empted.
- 33 tool calls, 34.4k tokens, 549s.
- NOTE: harness blocked subagent file write; evidence persisted by orchestrator.
