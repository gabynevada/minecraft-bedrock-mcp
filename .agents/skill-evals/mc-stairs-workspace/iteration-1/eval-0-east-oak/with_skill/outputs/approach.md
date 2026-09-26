# Approach: 6-Step East-Facing Oak Staircase

## Parameter Resolution

| Parameter      | Value                        |
|---------------|------------------------------|
| facing        | east                         |
| weirdo_direction | 0 (east → +X travel)     |
| sign          | +1                           |
| travel axis   | X                            |
| width axis    | Z                            |
| start (x,y,z) | (10, 64, 20)                 |
| steps         | 6                            |
| width         | 5                            |
| material      | oak                          |
| landing       | true                         |

## Coordinate Derivation

For east-facing, travel proceeds along +X and width spans along Z:

- z_center = 20 (start Z, which is the width center)
- w_half = floor(5/2) = 2
- w_min = 18 (walkable Z low edge)
- w_max = 22 (walkable Z high edge)
- z_left = 17 (balustrade column, −Z side)
- z_right = 23 (balustrade column, +Z side)

Per step i (0..5):
- x_step = 10 + i  (travel coord advances +1 per step)
- y_step = 64 + i  (height rises +1 per step)

Step table:

| i | x_step | y_step |
|---|--------|--------|
| 0 | 10     | 64     |
| 1 | 11     | 65     |
| 2 | 12     | 66     |
| 3 | 13     | 67     |
| 4 | 14     | 68     |
| 5 | 15     | 69     |

## Build Order (per the skill procedure)

For each step, four sub-commands are issued in this order:

1. **Wedge fill** — fills `oak_planks` from y_start=64 up to y_step across the full Z span (z=17..23, including balustrade columns). This creates the solid stacked riser behind each tread.

2. **Stair treads** — replaces the top plank row with `oak_stairs ["weirdo_direction"=0]` over the walkable width only (z=18..22).

3. **Balustrade stair blocks** — places the same stair block at the outer balustrade columns (z=17 and z=23) to widen the profile and provide a base for fence posts.

4. **Fence rails (2-tall overlap trick)** — places fence posts at y_step+1 and y_step+2 on both sides (z=17 and z=23). On step 5 (the last step), only the lower post (y_step+1) is placed — the upper cap is skipped to avoid an orphaned floating post.

## Landing

The landing extends 3 blocks east from the last step (x=16, 17, 18) at y=69:

- Platform: `oak_planks` fill across x=16..18, z=17..23
- Left rail: oak_fence along x=16..18, y=70, z=17
- Right rail: oak_fence along x=16..18, y=70, z=23
- Far-end rail: oak_fence along x=18, y=70, z=18..22 (inner width only, matching skill's w_min..w_max convention)

## Key Decisions

- **weirdo_direction=0** for east-facing per the skill's lookup table. This makes the stair block face so a player walking east (+X) ascends without jumping.
- **Width axis is Z** for east/west travel — confirmed by the skill ("X→travel uses Z for width").
- **Wedge fill spans z=17..23** (balustrade columns included) to give each step a clean solid back-face and ensure balustrade stair blocks have material beneath them.
- **Upper cap omitted on step 5** per the skill's explicit rule: "Do not place the upper post on the final step — no neighbor exists at that y, leaving an orphan floating stick."
- **Landing far-end fence** covers z=18..22 (w_min..w_max) to leave the corners open where the side rails already terminate.
- All commands are intended to be submitted as a single `batch` call in practice, per the skill's performance guidance.
