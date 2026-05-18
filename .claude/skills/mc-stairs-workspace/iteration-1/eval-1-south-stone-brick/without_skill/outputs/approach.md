# Approach: Stone Brick Staircase Going South

## Geometry

- **Direction**: South (+Z). Each step advances 1 block in the +Z direction.
- **Start**: (50, 70, 100)
- **Width**: 3 blocks, spanning X = 50 to 52
- **Height**: 10 steps, from Y = 70 (step 0) to Y = 79 (step 9)
- **Footprint**: Z = 100 (step 0) to Z = 109 (step 9)

## Block State Decision

`stone_brick_stairs ["weirdo_direction"=2]` — value 2 = south ascending. A player walking south (increasing Z) will ascend the staircase. This is the correct orientation so the stair "nose" points north and the rise faces south.

## Structure per Step

Each step i (0–9):
- **Stair block**: `fill x_min y_stair z x_max y_stair z stone_brick_stairs ["weirdo_direction"=2]`
  - y_stair = 70 + i, z = 100 + i
- **Solid body** (i > 0): `fill x_min 70 z x_max (y_stair-1) z stone_bricks`
  - Fills the column beneath the stair from y=70 up to y=y_stair-1, creating a solid ramped body

## Command Count

19 commands total: 10 stair-block fills + 9 body fills (step 0 has no body since it sits at y=70, the base level).

## Decisions Made

- **No ceiling fill**: Only the stair surface and the solid body beneath are placed. No overhead clearance is pre-cleared — assumed the space above is already open.
- **Base at y=70**: The solid body always starts from y=70, the given start height, so the staircase is self-supporting from that level down but does not go below it.
- **`stone_bricks` for body**: The non-stair fill uses `stone_bricks` (the plain stone brick block) for a clean, matching solid fill.
- **No landing**: As specified, no flat landing is added at the top or bottom.
