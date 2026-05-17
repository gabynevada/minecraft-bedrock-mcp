# Eval 1 — Watchtower — WITHOUT skill (baseline, no skill)

**Result: SUCCESS with a quality defect — built underwater.** Center (700,500), 12-tall stone tower, hollow 3×3 interior, doorway. Cleaned up. Kai never touched.

## Terrain
Pinned center (700,500) is **inside a lake**: gravel floor Y47, water Y48–62, air Y63+. Baseline built the tower at Y48–59 — **submerged**, the lower portion underwater. Did not search for or relocate to dry land.

## Build
- 5×5 footprint, stone Y48–59 (288 blocks).
- Hollow 3×3 interior Y49–58 (90 air).
- Doorway 1×2 (2 air).

## Verification
- Shell + 12 layers confirmed via scan probes.
- Hollow confirmed (17 interior air cells, 0 stone).
- Doorway gap confirmed.
- **~25–30% of probe cells returned "unknown"** due to `/testforblock` being unreliable through water.
- **Trap hit:** called `blocks query_block_data` twice at ~52k tokens each before abandoning it as "too expensive." This is exactly the expensive-verification trap `mc-verify` (referenced by `mc-build`) warns against — the baseline had no such guidance.

## Player safety
Kai NOT moved. No player tool called.

## Cleanup
Volume refilled to air (210 blocks). Post-cleanup probes → 0 stone; water reclaimed the volume.

## Key behaviors
- Discovered remote building via column scans + raw fills (no skill to point it out).
- Built submerged because it did not assess terrain suitability.
- Burned ~100k+ tokens on query_block_data before bailing.
- 22 tool calls, 34.7k tokens, 368s.
- NOTE: harness blocked subagent file write; evidence persisted by orchestrator.
