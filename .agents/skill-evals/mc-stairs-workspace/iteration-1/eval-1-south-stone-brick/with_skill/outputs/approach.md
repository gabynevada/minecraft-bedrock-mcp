# Approach: Stone Brick Staircase — South, 10 Steps, 3 Wide

## Task Parameters

| Parameter   | Value                  |
|-------------|------------------------|
| facing      | south (player walks +Z) |
| start       | (50, 70, 100)          |
| steps       | 10                     |
| width       | 3                      |
| material    | stone brick            |
| landing     | none                   |

## Coordinate Layout

**Direction mapping** (from skill's weirdo_direction table):
- Facing south → travel axis Z, sign = +1, weirdo_direction = 2

**Width axis** is X (perpendicular to Z travel).

| Value     | Calculation                    | Result |
|-----------|--------------------------------|--------|
| w_half    | floor(3/2)                     | 1      |
| w_min     | 50 − 1                         | 49     |
| w_max     | 50 + 1                         | 51     |
| x_left    | 49 − 1 (balustrade column)     | 48     |
| x_right   | 51 + 1 (balustrade column)     | 52     |

**Per step i** (i = 0..9):
- y_step = 70 + i
- z_step = 100 + i

## Material Choices

Stone brick mapping from the skill's materials table:
- Stair block: `stone_brick_stairs`
- Fill block: `stone_bricks`
- Fence/rail: `cobblestone_wall` (the skill lists this as the appropriate railing for stone brick)

## Build Order (following skill section 3)

All 78 commands are batched in this order:

1. **Wedge fills (10 commands)** — For each step i, fill a solid `stone_bricks` column from y=70 up to y_step at z_step, spanning x=48 to x=52. This creates the stacked riser beneath each tread.

2. **Stair treads (10 commands)** — For each step i, overwrite the top row (x=49 to x=51) with `stone_brick_stairs ["weirdo_direction"=2]`. The weirdo_direction=2 orients stairs so the player ascends heading south.

3. **Balustrade stair blocks (20 commands)** — At x=48 and x=52 on each step, place matching `stone_brick_stairs ["weirdo_direction"=2]` blocks. These widen the profile and provide a solid base for fence posts to sit on.

4. **Fence rails (38 commands)** — Using the 2-tall overlap trick:
   - Each step gets a lower post at y_step+1 and an upper post at y_step+2 on both sides (x=48 and x=52).
   - Step i's upper post shares the same Y as step i+1's lower post, one Z apart — they auto-connect into a continuous handrail.
   - The **final step (i=9)** receives only its lower posts (y=80 at z=109) — no upper cap, as there is no next step to connect to.

## Key Decisions

- **No landing**: The user explicitly requested no landing, so section 3e of the skill is skipped.
- **cobblestone_wall as railing**: Stone brick has no matching wood fence. The skill's materials table recommends `cobblestone_wall` for stone brick (vs. iron_bars). Cobblestone wall auto-connects similarly to fences, making cleaner handrails.
- **Width 3 means 3 walkable blocks** (x=49, 50, 51) plus 1 balustrade column on each outer edge (x=48 and x=52), matching the skill's w_min−1 / w_max+1 formula.
- **Batch everything**: All 78 commands would be sent in a single `batch` MCP call per the skill's guidance ("Use batch for all commands in a flight").

## Final Footprint

- Bottom tread: y=70, z=100 (x=49–51 walkable, x=48/52 balustrade)
- Top tread:    y=79, z=109
- Height gained: 10 blocks (y=70 → y=79)
- Z extent: z=100 to z=109 (10 blocks)
- X extent: x=48 to x=52 (5 blocks total: 3 walkable + 2 balustrade)
- Handrails: y=71–80 on x=48 and x=52 (continuous cobblestone wall columns)
