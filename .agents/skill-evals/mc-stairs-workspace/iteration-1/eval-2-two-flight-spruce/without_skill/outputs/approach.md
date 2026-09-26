# Two-Flight Spruce Staircase — Approach

## Layout

- **Start point:** (0, 80, 200)
- **Flight 1:** 8 steps ascending north. Each step: Z decreases by 1, Y increases by 1.
  - Step 1: (0, 80, 200) ... Step 8: (0, 87, 193)
- **Landing:** A single flat spruce_planks block at (0, 88, 192), connecting the two flights.
- **Flight 2:** 6 steps ascending east from the landing. Each step: X increases by 1, Y increases by 1.
  - Step 1: (1, 89, 192) ... Step 6: (6, 94, 192)

## Block State Decisions

The task spec states:
- `weirdo_direction`: 0=east ascending, 1=west, 2=south, 3=north

I interpreted these values as the direction the staircase **ascends toward** (the direction the player walks upward):

- **Flight 1 (ascending north):** `weirdo_direction=3`
- **Flight 2 (ascending east):** `weirdo_direction=0`

All stair blocks use: `spruce_stairs ["weirdo_direction"=N]`

## Structural Fill

Each stair step uses:
1. A `spruce_stairs` block at the step's surface position.
2. A `fill` of `spruce_planks` from y=80 up to one below the stair surface, to create solid structural support and avoid floating steps.

The first step of flight 1 sits directly at y=80 (ground level), so it needs no fill below. Each subsequent step gets a progressively taller pillar.

## Landing

A single `spruce_planks` block at (0, 88, 192) plus a fill column beneath it serves as the transition platform between the two flights. This gives the player a flat spot to stand before turning east.

## Notes / Tradeoffs

- The landing is 1 block wide (same X=0, Z=192). This is the minimal footprint. A wider landing could be added for aesthetics.
- Structural fills go down to y=80 (the starting elevation). If the terrain is not flat, some fills might place blocks inside existing terrain, which is harmless but could be optimized.
- Comments in commands.json are included for clarity but would need to be stripped before sending to an actual Bedrock batch command queue.
