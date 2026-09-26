# Approach: 6-Step East-Ascending Oak Staircase

## Geometry

- **Start position**: (10, 64, 20)
- **Direction**: East (increasing X)
- **Width**: 5 blocks (Z = 20 to Z = 24)
- **Steps**: 6 steps, each shifting +1X and +1Y
- **Step surface heights**: Y=64 (X=10), Y=65 (X=11), ..., Y=69 (X=15)
- **Landing top surface**: Y=70, X=16 to X=18 (3 blocks deep)

## Block State Decisions

- **Stair block**: `oak_stairs ["weirdo_direction"=0]`
  - `weirdo_direction=0` = east-ascending (player climbs east)
  - Bracket syntax used as required by Bedrock 1.20+ (no legacy data values)

## Structure Layout

### Stair Steps (X=10 to X=15)
Each step consists of:
1. A solid **oak_planks** fill column from Y=64 up to one below the stair surface (provides a solid base so the step doesn't float).
2. A row of **oak_stairs** at the top surface, spanning the full 5-block width (Z=20–24).

Step 1 at X=10 has no planks base (Y=64 is ground level, stair placed directly).

### Landing (X=16 to X=18, Y=70)
- Solid oak_planks base fill from Y=64 to Y=70 for the 3x5 landing.
- Top surface at Y=70 is flat oak_planks (no stair blocks needed on a flat landing).

### Fence Rails
Fence rails are placed **outside** the 5-block walkable width:
- **South rail**: Z=19
- **North rail**: Z=25

For each of the 6 steps, two fence posts are placed at:
- Y = step_surface + 1 (just above step, connects to adjacent post)
- Y = step_surface + 2 (top of rail)

This creates a stepped handrail that rises with each step, giving the appearance of a continuous railing.

For the landing:
- South and north fence rows run along Z=19 and Z=25 at Y=71 (one above landing surface Y=70), from X=16 to X=18.
- An east end cap fence row at X=19, Z=19 to Z=25 closes the landing perimeter.

## Command Count

- 6 stair-surface fill commands
- 5 planks base fill commands (steps 2–6; step 1 needs none)
- 1 landing base fill command
- 1 landing surface fill command
- 24 fence setblock commands (12 per side, 2 per step × 6 steps)
- 3 fence fill commands for landing perimeter

**Total: 40 commands**

## Notes

- The staircase is designed to be navigable without jumping — oak stair blocks provide the correct half-step geometry natively.
- Fence posts are stepped (not a diagonal line) which matches how Minecraft fence connection logic works — adjacent same-height fences connect horizontally, creating a proper rail segment at each step.
- The landing is 3 blocks deep (X=16–18) to give players comfortable room to stop or turn around.
