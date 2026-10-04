---
name: mc-build
description: Reliably build structures with the minecraft-bedrock MCP tools. Use whenever placing more than a handful of blocks, building anything tall, or building away from where players currently are. For large or multi-structure builds, use this to split the work across a team of subagents so it finishes faster.
---

# mc-build

Reliable building on the `minecraft-bedrock` MCP server. Built from hard-won session experience — these steps exist because each one maps to a way builds silently fail. Understand the reason behind a step and you can adapt it; skip it blind and the build breaks without telling you.

## Critical facts

- **Blocks only place in loaded/active chunks.** Building away from any player fails partially or fully with "0 blocks filled" / "block couldn't be placed". This is the #1 cause of broken builds, and it fails _silently_ — the command often still returns.
- **Load remote chunks with a `tickingarea`, never by moving the connected player.** `execute_command tickingarea add <x1> <y1> <z1> <x2> <y2> <z2> <name>` keeps the build box active without moving anyone; `schematic`/`batch`/`blocks` auto-load against it. Moving or re-gamemoding a player to load chunks is fragile and, in a shared/multi-agent world, _corrupts every concurrent build_ — one player can't be in several places. Default to tickingarea-only and touch no player at all. Stage a real player solely when a human genuinely needs eyes on the build, and never in a shared world.
- **Ticking areas are capped (~10 in this world).** Each worker must use a uniquely-named area and remove it when done, or later builds silently fail to load.
- **Use typed states for loaded block edits.** `blocks` accepts `block_id:"minecraft:oak_stairs", states:{weirdo_direction:2}` and automatically loads the region. Do not embed bracket syntax in `block_id`; inline states belong only in raw commands. Read `minecraft://blocks/minecraft:oak_stairs` for runtime-supported states.
- **Verify with cheap, targeted reads** — see Verifying. For block ids/states (oriented stairs/logs/doors, id traps like `wooden_door`), see `mc-detail` / its `references/bedrock-states.md`; do not look states up with `minecraft_wiki` (it truncates the tables).

## Procedure

1. **Resolve a player.** `execute_command list` (or `player list_all_players`) for online names. Pass `player_name` explicitly when more than one may be online — see `mc-player`. You usually don't act _on_ the player; you just need to know who's there and stay away from them.
2. **Survey once, then validate the chosen site.** `scan` loads missing chunks automatically; do not move a player to scan.
   - Call `scan` with `action:"survey"`, explicit 2D `bounds:{min:{x,z},max:{x,z}}` (or `target:{x,z}` / `target:{player_name}` and `radius`), and `footprint:{width,depth,height}`. It returns a surface map, heuristic candidate IDs, and up to five unvalidated sites. All bounds are inclusive; a floor at Y=64 belongs inside the proposed construction envelope.
   - For a build beside an existing house, identify its candidate on the map. If its full extent is uncertain, call `inspect` with the survey's `snapshot_id` and `candidate_id`; otherwise use exact known bounds. Candidates describe observed surfaces and can merge connected objects, so preserve uncertain neighboring areas conservatively. Use `reference`, `side`, and `setback` on the survey to constrain site suggestions.
   - Call `scan` with `action:"validate_site"`, the proposed 3D `bounds`, optional `clearance`, and the neighbor bounds in `exclude` plus `setback`. It freshly checks every required air cell and support cell. Only `status:"clear"` authorizes treating that site as empty and supported. `blocked` means change the plan; `unknown` means resolve the unread cells. A clear result is not a reservation: revalidate after relevant edits or delays.
   - **Stop scanning when the reference and site are resolved.** No routine center/corner probes or repeated views are needed. Reuse `inspect` snapshots for other views; they are historical and never validate a site. If no flat dry site fits, narrow the question to the obstruction or choose another location. Plan any grading explicitly and validate the resulting envelope afterward.
   - Keep the construction envelope within the Overworld build range (-64..319). Add a uniquely named ticking area only when subsequent raw build commands need it.
3. **Build coarse-to-fine:**
   - Floor: one `/fill … <material>`.
   - Solid mass: one `/fill … <material>` for the full volume (Bedrock `/fill` cap ~32768 blocks; split larger volumes).
   - Carve / detail: batched `/fill … air` (see Batching).
   - **Hollow box?** `/fill … hollow` fills _all six_ faces — including a floor and a ceiling. For a room/tower whose interior must stay open (a staircase, a top doorway), place the four walls as explicit `/fill`s instead, so you don't seal a slab inside. (This silently blocked a staircase until a geometry probe caught it.)
   - **Seat the build leanly.** Uneven ground tempts a full solid foundation slab — resist it. Raise the base Y to the _highest_ surface point in the footprint and add support only where a gap actually opens up (pillars under corners, a thin grade strip under a wall line). A 17-block grade once ballooned into a 48k-block slab nobody asked for. Report whatever grading you do; never silently grow the requested structure into extra foundations or platforms.
4. **Verify cheaply** (see Verifying).
5. **Recover from transient disconnects.** Fills returning "World not available" mean the behavior pack lost contact with the bridge (BDS down, pack unloaded, Docker bridge stopped), not that the build finished. Poll `world get_connection_info` until `isValid:true`, wait, resume the remaining fills, and re-verify the affected region — a half-built structure looks "done" if you trust the last success message.
6. **Restore:** place any markers, remove _your_ ticking area, and only return a player to a spot if you legitimately staged one.

## Verifying

Confirm state with cheap, deterministic reads:

- **Look at it.** `scan` with `action:"inspect"`, exact 3D `bounds`, and `render:{views:["iso","north","top"]}` renders the build from one read. Add `render.cut_y` (a storey's floor-block Y + 2) to see the interior. Reuse the returned `snapshot_id` for another view without rereading the world. For a first-person view, use `look`.
- `block_query` with `op:"read"` and exact 3D `bounds` reads a slice or volume with full block states. Check coverage before interpreting gaps; unread cells are not air.
- `testforblock` at a few decisive points (wall height, interior air for hollow, doorway gap).
- Include one **discrimination control**: test a known-air cell _for_ the solid block and confirm it correctly fails — proves your probe distinguishes air from solid rather than rubber-stamping. (See `mc-verify` for more.)

## Copy, rotate or mirror an existing build

There is no copy/rotate tool — use Bedrock's own commands through `execute_command` (they keep every block and its state):

- **Copy:** `clone <x1> <y1> <z1> <x2> <y2> <z2> <dx> <dy> <dz>`.
- **Rotate / mirror:** `structure save <name> <x1> <y1> <z1> <x2> <y2> <z2> false memory` (`false` = leave mobs/items behind; omit it to copy them too), then `structure load <name> <dx> <dy> <dz> <0_degrees|90_degrees|180_degrees|270_degrees> <none|x|z|xz>`.
- Load the destination with a `tickingarea` first, then `scan inspect` with exact destination bounds to check the result. For portable state-preserving copies, use `schematic action:"capture"` and pass `data.result` to `schematic` with the new `origin`.

## Parallelize with a team of agents

For large or multi-structure builds, divide the work across subagents — six independent builds ran concurrently in one shared world with zero collisions, so this is reliable _when partitioned correctly_. It's the difference between ~290s and a single agent grinding for many minutes.

When to do it: the build is large (tens of thousands of blocks), naturally splits into sections (towers, wings, a long wall), or is several separate structures. Skip it for small builds — orchestration overhead exceeds the benefit; a single agent handled a tower / 25×25 wall / 9×9 house just fine.

How to partition safely (each rule maps to a failure mode):

- **Spatially disjoint regions.** Give each worker a build volume that does not overlap any other's, so concurrent fills never race for the same blocks. Split by structure, or slice a big volume into bands.
- **One uniquely-named tickingarea per worker**, created and removed by that worker. Respect the ~10-area cap: keep concurrent workers well under it.
- **No worker touches any player.** This is what makes concurrency safe at all — every worker is tickingarea-only. A single shared player yanked by several workers corrupts all of them.
- **Each worker follows this skill** (probe its own site, coarse-to-fine, cheap verify, clean up) and returns its evidence: counts, verification samples, cleanup confirmation.
- **Orchestrator owns the seams.** Compute the partition and the boundaries where two workers meet, spawn all workers in one batch, then after they return, verify the seam lines specifically — that's the one place a partition bug hides.

## Batching

- Use `batch` for bounded ordered command groups and `jobs` for large streams with progress and retry receipts. Avoid flooding the bridge with individual command calls when one ordered batch expresses the operation.
- For generated geometry, write a local script that emits the command list and **run-length-encodes contiguous fills** (one carve collapsed from 450 columns to 241 commands). Read the file, issue in batches of ~48. (Pattern from prior sessions; exercise it on real generated geometry before trusting the encoder.)
