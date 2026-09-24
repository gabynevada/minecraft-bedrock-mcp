---
name: mc-stairs
description: Build walkable, railed staircases in Minecraft Bedrock via the MCP tools. Use whenever the user asks to build stairs, a staircase, steps, or a ramp between two heights — including multi-level staircases connecting building floors, exterior steps from ground to a platform, internal stairwells, or any structure where a player needs to move between y-levels without jumping. Trigger on "stairs", "staircase", "steps going up/down", "connect floor 1 to floor 2", "ramp", "walk between levels".
---

# mc-stairs

Builds walkable, railed staircases on the `minecraft-bedrock` MCP server. All mechanics are verified in-world. Each step is 1 block rise + 1 run, which Bedrock traverses without jumping.

## Pick the construction style FIRST

| style              | when                                                                                | treads                  | underneath                |
| ------------------ | ----------------------------------------------------------------------------------- | ----------------------- | ------------------------- |
| **open** (default) | inside a building, between floors, anywhere with a room around it                   | stair blocks only       | hollow — open space below |
| **solid**          | exterior ground→platform, stairs cut into terrain/hillside, a freestanding monument | stair blocks on a wedge | solid wedge fill          |

**Default to `open` for anything indoors or between floors.** A solid wedge inside a house fills the room with a block mass and wastes ~80% of the floor — this was the #1 failure in testing. Only use `solid` when the stair is against terrain or is meant to read as a massive ramp.

## Critical facts

- **Block-state syntax is Bedrock bracket style, never legacy data values.**
  ✓ `oak_stairs ["weirdo_direction"=3]` ✗ `oak_stairs 3` (fails on this server)
- **This server rejects some modern block ids.** Doors must use the legacy id `wooden_door` (not `oak_door`); place only the lower half — Bedrock auto-creates the upper. If a `setblock`/`fill` fails with `Syntax error: Unexpected "<block>"`, try the legacy id before assuming a syntax problem.
- **Open treads still need an outer stringer.** The fence handrail sits on a sloped solid edge (the "stringer"/balustrade). Drop the stringer and every fence post floats in mid-air. Open the _inner treads_, never the _outer rail column_.
- **Fence posts use the 2-tall overlap trick** or they look like disconnected sticks (see Rail system).
- **Skip the upper cap post at the very last step** — no neighbor to link to → floating orphan.
- **Use `batch`** for all commands in a flight. **Add a `tickingarea`** first if building away from any player (see `mc-build`).

## Facing / weirdo_direction reference

| facing | player walks | travel axis | sign | weirdo_direction |
| ------ | ------------ | ----------- | ---- | ---------------- |
| north  | toward −Z    | Z           | −1   | 3                |
| south  | toward +Z    | Z           | +1   | 2                |
| east   | toward +X    | X           | +1   | 0                |
| west   | toward −X    | X           | −1   | 1                |

**Width axis** is always perpendicular to travel.

## Rail system: the 2-tall overlap trick

For each step i (y_i = y_start + i), on each railed side place **two** fence posts:

- Lower post: `y_i + 1`
- Upper post: `y_i + 2` _(omit on the final step — orphan otherwise)_

Step i's upper post sits at the same y as step i+1's lower post, 1 block apart in travel → they auto-connect into a continuous handrail.

The lower post **must sit on the stringer stair block at `y_i`** (see step c). No stringer = floating rail.

## Procedure

### 1. Gather parameters

| param           | default                                      | notes                                                                |
| --------------- | -------------------------------------------- | -------------------------------------------------------------------- |
| `style`         | `open` indoors, `solid` for terrain/exterior | see table above                                                      |
| `facing`        | (required)                                   | direction player walks to ascend                                     |
| `start` {x,y,z} | (required)                                   | block coords of the **bottom tread**                                 |
| `steps`         | (required)                                   | = total height gained = (upper floor Y − lower floor Y)              |
| `width`         | **2**                                        | walkable blocks. 2 fits a house; use 3+ only for grand/public stairs |
| `material`      | `oak`                                        | prefix for stair/plank/fence ids                                     |
| `railing`       | `fence`                                      | `fence` or `none`. A side against a wall needs no railing            |

Stair block `{material}_stairs`, fence `{material}_fence` (stone/brick → `cobblestone_wall` or `iron_bars`).

### 2. Reachability — the bottom step must be boardable

The bottom tread must have **≥1 (prefer 2) blocks of open standing floor in front of it**, on the approach side. **Never place the bottom tread flush against a wall** — the player then has nowhere to stand to step onto it and the stair is unusable (failure #2 in testing).

So when fitting a flight into a room, inset `start` away from the back wall: e.g. interior runs z721–729, ascend north → put the bottom tread at z=727, leaving z=728/729 as the open boarding apron, and the top tread at z=722.

### 3. Compute positions

For each step i (0 = bottom, steps−1 = top):

```
y_step       = y_start + i
travel_coord = travel_start + (sign × i)        # z or x per facing
```

Walkable columns: `width` blocks along the width axis (e.g. x_w0 .. x_w1).
Rail column(s): the column(s) one block outside the walkable span on each **open** side. A side flush to a wall gets no rail column.

### 4. Build the flight (one batch)

**Command order matters.** The top tread sits _at_ `slabY` (the upper floor's slab level), so it lands inside the §5 stairwell-hole rectangle. If you cut the hole after laying treads, the `air` fill erases the top tread. **Always emit the §5 hole `fill … air` first, then treads, then stringer, then rail, then guard rail.** In one batch, commands run in array order — put the air fill at the front.

**a) Treads** — at each step, the walkable columns:

```
fill {x_w0} {y_step} {t}  {x_w1} {y_step} {t}  {material}_stairs ["weirdo_direction"=N]
```

**b) Wedge fill — `solid` style ONLY.** Skip entirely for `open`:

```
fill {x_w0} {y_start} {t}  {x_w1} {y_step} {t}  {material}_planks
```

**c) Stringer (balustrade)** — on every **open/railed** side, a stair block at tread height. This is what the fence stands on:

```
setblock {x_rail} {y_step} {t}  {material}_stairs ["weirdo_direction"=N]
```

**d) Fence rail** — 2-tall overlap on each railed side, skip upper on the last step:

```
setblock {x_rail} {y_step+1} {t}  {material}_fence
setblock {x_rail} {y_step+2} {t}  {material}_fence    ← omit if last step
```

### 5. Stairwell opening in the floor above — span the WHOLE run

When a flight pierces the floor/ceiling above, cut a hole in that slab. **The hole must cover the full horizontal run of the staircase, not just the top landing.** While _ascending_, the player's hitbox straddles the next block up and the head reaches slab level ~2 steps before the top — a hole that only covers the top steps clips the head and the stair becomes impassable (failure #3 in testing).

Open the slab across the **stair width columns**, for the **entire travel extent of the run** (bottom tread coord → top tread coord). Leave solid:

- the **landing tile** just past the top tread (where the player steps off — they need floor there), and
- the **approach apron** in front of the bottom tread.

**Emit this `fill … air` BEFORE the §4 treads** (see §4 "Command order"). The top tread lives at `slabY` inside this rectangle; carving the hole afterward would delete it.

```
fill {x_w0} {slabY} {t_bottom}  {x_w1} {slabY} {t_top}  air
```

### 6. Guard rail around the upper opening

People walking the upper floor will fall down the open shaft. Rail the opening with fence at `slabY+1` on every edge that borders walkable floor. **Leave only the stair-mouth open** (the landing tile + the first step or two — where you intentionally step down). Edges against a wall need no rail. Tie corners together so the rail is continuous.

### 7. Verify

Probe a column mid-run and near the top: confirm tread at `y_step`, **air for `y_step+1`, `y_step+2`** (headroom) all the way up, and that the stringer block sits directly under the lowest fence (no float). Then teleport a player to the bottom and walk up — no jump, no head-clip, no fall hazard up top. If a step needs a jump, weirdo_direction is flipped — swap it (0↔1, 2↔3) and rerun treads + stringer.

## Multi-level (chained flights)

- Each flight from floor N to N+1 is its own `open` flight with its own stairwell hole in the N+1 slab and its own guard rail.
- **Put consecutive flights on opposite walls** (flight 1 west, flight 2 east, …). Stacking both in the same footprint re-crowds the room and forces awkward hole-crossing; opposite walls keep every floor's center clear.
- The player exits flight 1 onto the landing, crosses the open floor, and boards flight 2 from its own inset apron — so flight 2 also obeys §2 (bottom step off the wall).

## Materials reference

| user says    | stair                 | fill (solid only) | fence/rail                       |
| ------------ | --------------------- | ----------------- | -------------------------------- |
| oak          | `oak_stairs`          | `oak_planks`      | `oak_fence`                      |
| spruce       | `spruce_stairs`       | `spruce_planks`   | `spruce_fence`                   |
| dark oak     | `dark_oak_stairs`     | `dark_oak_planks` | `dark_oak_fence`                 |
| acacia       | `acacia_stairs`       | `acacia_planks`   | `acacia_fence`                   |
| stone brick  | `stone_brick_stairs`  | `stone_bricks`    | `cobblestone_wall` / `iron_bars` |
| cobblestone  | `cobblestone_stairs`  | `cobblestone`     | `cobblestone_wall`               |
| brick        | `brick_stairs`        | `bricks`          | `brick_wall`                     |
| nether brick | `nether_brick_stairs` | `nether_bricks`   | `nether_brick_fence`             |

## Worked example: open 2-wide oak flight inside a house, floor 1 → floor 2

House interior x −43..−35, z 721..729. Floor-1 surface y70, floor-2 slab y75 (climb 6). Flight against the **west wall** (x −43,−42 walkable; wall at x −44 needs no rail; x −41 is the open/rail side). Ascend **north**: weirdo=3, sign −1, travel = Z.

Bottom tread inset to z=727 (apron at z=728/729), top tread at z=722, landing tile z=721 stays solid.

Step i → y=70+i, z=727−i: (70,727)(71,726)(72,725)(73,724)(74,723)(75,722).

```
# 5) Stairwell hole FIRST — FULL run z722..727 across the stair columns; z721 landing & z728+ apron stay solid
#    Must precede the treads: the top tread (y75 z722) sits in this rectangle and would be erased if cut after.
fill -43 75 722 -42 75 727 air

# a) Treads (walkable x −43,−42)
setblock -43 70 727 oak_stairs ["weirdo_direction"=3]   (… +1y/−1z each step, x −43 and −42)
setblock -43 75 722 oak_stairs ["weirdo_direction"=3]   ...

# c) Stringer on the open side (x −41), tread height — fence base
setblock -41 70 727 oak_stairs ["weirdo_direction"=3]   (… through −41 75 722)

# d) Fence rail (x −41), 2-tall overlap, skip upper on the top step
setblock -41 71 727 oak_fence
setblock -41 72 727 oak_fence
... (i4) setblock -41 75 723 oak_fence / -41 76 723 oak_fence
(i5)     setblock -41 76 722 oak_fence            # lower only — no upper

# 6) Guard rail on floor 2 at slabY+1=76, around the opening, stair-mouth left open
fill -41 76 722 -41 76 728 oak_fence      # open (east) edge
fill -43 76 728 -41 76 728 oak_fence      # south edge; west = wall, north = stair mouth (open)
```

Flight 2 (floor 2 → 3) is the mirror on the **east wall** (walkable x −36,−35; rail/stringer x −37; hole in the y81 slab; guard rail at y82).
