# Approach: Two-Flight Spruce Staircase

## Overview

Two-flight L-shaped staircase in spruce wood: 8 steps north then 6 steps east, connected by a corner landing. 116 total commands, all batched per the skill's requirement.

## Flight 1 — North, 8 steps

**Parameters:**
- facing = north, weirdo_direction = 3, sign = -1, travel axis = Z
- start = (0, 80, 200), width = 5 (default)
- w_min = -2, w_max = 2 (centered on x=0); x_left = -3, x_right = 3

**Step mapping:** step i → z = 200 - i, y = 80 + i
- Step 0: (z=200, y=80) ... Step 7: (z=193, y=87)

**Components built:**
1. Wedge fills: `fill x_left y_start z_step x_right y_step z_step spruce_planks` — solid rising column under each tread
2. Stair treads: width -2..2 overwritten with `spruce_stairs ["weirdo_direction"=3]`
3. Balustrade: stair block at x=-3 and x=3 each step
4. Fence rails: 2-tall posts at x=-3/x=3 per step; upper post omitted on step 7 (last)
5. Landing: 3 blocks deep (z=192..190, y=87) — surface + 3-sided fence

## Landing as corner platform

Per the skill's multi-level rule: when flights turn, the landing of flight 1 acts as the corner platform. Flight 1's landing occupies x=-3..3, z=190..192, y=87. This is wide enough (7 blocks) in both axes to smoothly transition to the eastward flight.

## Flight 2 — East, 6 steps

**Parameters:**
- facing = east, weirdo_direction = 0, sign = +1, travel axis = X, width axis = Z
- start x = 4 (first block east of the landing), y = 87, z_center = 191
- z_center = 191 (center of the landing's Z span: 190..192 midpoint)
- w_min_z = 189, w_max_z = 193; z_left = 188, z_right = 194

**Step mapping:** step i → x = 4 + i, y = 87 + i
- Step 0: (x=4, y=87) ... Step 5: (x=9, y=92)

**Components built:**
1. Wedge fills: `fill x_step y_start z_left x_step y_step z_right spruce_planks` (note: for E/W facing, fill is along Z axis)
2. Stair treads: z=189..193 overwritten with `spruce_stairs ["weirdo_direction"=0]`
3. Balustrade: stair block at z=188 and z=194 each step
4. Fence rails: 2-tall posts at z=188/z=194 per step; upper post omitted on step 5 (last)
5. Landing: 3 blocks deep east (x=10..12, y=92) + 3-sided fence

## Key Decisions

**Width centering for flight 2:** The landing Z span is 190-192 (3 blocks walkable, 5 with balustrade). To give flight 2 the full default 5-block width, z_center = 191 was chosen, making the walkable zone z=189..193. This extends slightly past the landing edges but gives a proper 5-wide stair.

**No skip of flight 1's fence at the landing entrance:** The skill notes that "The landing fence rails from flight 1 serve as the entrance fence for flight 2 — no extra post needed." Flight 1's landing already has fence on both Z sides (x=-3 and x=3 columns), which serve as the entrance markers. Flight 2's z_left/z_right fence starts at x=4 (the first step), directly adjacent.

**Fence on final steps:** The upper fence post is omitted only on the very last step of each flight (step 7 for flight 1, step 5 for flight 2) per the 2-tall overlap rule — no neighbor exists above the top tread.

**Block-state syntax:** All stair orientations use Bedrock bracket syntax `["weirdo_direction"=N]`, never legacy data values.

## Result geometry

| | Start | End |
|---|---|---|
| Flight 1 | (0, 80, 200) | (0, 87, 193) |
| Landing | (-3..3, 87, 192..190) | — |
| Flight 2 | (4, 87, 191±2) | (9, 92, 191±2) |
| Final landing | (10..12, 92, 188..194) | — |

Total height gain: 12 blocks (80 → 92). Total commands: 116.
