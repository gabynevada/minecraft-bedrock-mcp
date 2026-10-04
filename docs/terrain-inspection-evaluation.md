# Terrain and nearby-building inspection evaluation

Evaluated baseline `34574cf` on 2026-10-04 using real Bedrock 1.26.52.3,
the local Docker test world, code inspection, and 53 passing focused tests.

The tools provide useful block reads and images, but leave structure selection
and site suitability to the model. For “build a house beside that house,” the
model must repeatedly translate pictures and aggregate counts into coordinates,
separate buildings from trees, and decide whether it has enough evidence to
build. The highest-value improvement is a tool that returns separate structure
candidates and checked building sites. Faster individual scans would also help.

The initial sections record the baseline evaluation. The implementation and
validation follow-up is recorded at the end of this document. Measurements below are
tool response times on the local Docker setup, without model reasoning time.
No transcript of the user's slow session was available, so these findings
explain plausible causes rather than attribute its exact elapsed time.

## Measured baseline

Started the stack with the [local-test-world skill](../.agents/skills/local-test-world/SKILL.md)
and its standard house, hill, tree, and pond scene. There were no players online;
the scene already had a ticking area. All measured structure scans returned
zero unknown samples. Images were opened and inspected. The stack and temporary
world were removed afterward.

| Operation               | Scope                                                 | Measured response time                                   |
| ----------------------- | ----------------------------------------------------- | -------------------------------------------------------- |
| `scan heightmap`        | 33 × 33 columns, default top image                    | **2.282 s median**, three calls: 2.282 / 2.225 / 2.293 s |
| `scan structure`        | 15 × 12 × 15 cells, six block-read batches, one image | **2.528 s median**, three calls: 2.502 / 2.528 / 2.560 s |
| Same house, three views | `iso`, `top`, `south`; same six batches               | 2.624 s, one call                                        |
| House and tree          | 25 × 12 × 25 cells, 15 batches, two images            | 4.186 s, one call                                        |
| Two houses and tree     | 25 × 12 × 25 cells, 15 batches, two images            | 4.358 s, one call                                        |
| `scan column`           | Eleven cells                                          | 1.355 s, one call                                        |
| `block_query get`       | One already loaded block                              | 0.191 s, one call                                        |
| `look`, low quality     | Explicit camera; 5,184 pixel rays                     | 2.000 s, one call                                        |
| `look`, default medium  | Explicit camera; 14,400 pixel rays                    | 2.693 s, one call                                        |

The single-call measurements are observations, not stable performance estimates.
Repeated identical scans did not become materially faster. Multiple views in
one call reused the same block reads and added little elapsed time in this run.
The sampled 2,700-cell house volume contained 1,991 air cells.

Local evidence, including scripts, arguments, results, and PNGs, is saved in
`/tmp/mc-terrain-evaluation/`. `measurements.json` holds the timing records;
`two-houses.json` holds the separate-building reproduction.

## Findings

### 1. Structure bounds do not identify an individual structure

[`renderVolume`](../src/utils/render/volume-ascii.ts) classifies materials and
takes one bounding box over every structural cell in the scan. It does not
separate connected components, assign building IDs, or select a building using
a seed block. The classification treats logs as structural, including tree
trunks. Stone and dirt buildings have the opposite problem: those materials
are classified as terrain.

Observed with the standard scene:

- House-only bounds: **x -1..9, y -61..-53, z -1..7**.
- House plus nearby tree: **x -1..10, y -61..-53, z -1..14**.
- After cloning the house 12 blocks east: **x -1..21, y -61..-53, z -1..14**.

The last result is a single `bbox` covering two houses and a tree, with no
component list. Exact reads confirmed a log in each house at `(0,-57,0)` and
`(12,-57,0)`, and loaded air between them at `(10,-57,0)`. This is not a chunk
loading failure. The images show the separate objects, but the model has to
correct the aggregate interpretation itself.

The existing bounds are useful as a rendering crop. They should not be treated
as the footprint of “the house” when multiple objects are in view.

### 2. The terrain result stops short of answering where a house fits

[`scan heightmap`](../src/tools/core/scan.ts) returns an image, bounds, global
height range, material percentages, and entities by default. It does not return
candidate empty rectangles, terrain variation per candidate, building setbacks,
entrance clearance, or a proposed foundation elevation.

The pack already collects surface coordinates and some ground-under-water or
foliage information, but individual columns are only exported with `detail:true`.
The default summary cannot answer “is this particular 9 × 9 footprint clear?”
without interpreting the image or obtaining more data. The highest surface may
be a roof or canopy; it is not necessarily suitable supporting ground.

There is also no explicit default heightmap coverage field such as
`unknownColumns` or `complete`. The material percentage calculation excludes
null columns. Images mark missing data, but callers should not need to infer
coverage from pixels. By contrast, voxel scans expose `stats.unknown` and warn
when samples are unread. This coverage gap was found in code inspection; the
live fixture did not reproduce unloaded terrain.

### 3. Every new scan incurs acquisition overhead

[`withLoadedRegion`](../src/utils/integration/ensure-loaded.ts) adds and removes
a temporary ticking area and waits **800 ms after a successful add**. Scans
use this helper even when a scene/player already keeps the area loaded. A
single-column request pays the same settling delay as a large volume.

Heightmaps await batches of 256 columns sequentially. Voxel scans await batches
of 512 cells sequentially. Each batch crosses the polling bridge. The pack
polls every tick when available and executes received tasks before posting
results; the effective round trip is not guaranteed to be one 50 ms tick.

There is no reusable scan snapshot exposed to the caller. Another tool call
to change the crop or examine the same area acquires it again. Multiple
`views` in one call already reuse a scan and should be preserved.

The measured few seconds per call become substantial after repeated
scan–interpret–adjust cycles. These measurements do not establish how much
time the user's agent spent reasoning between calls.

### 4. Scan limits shift search planning back onto the model

The default structure volume is `17 × 14 × 17 = 4,046` cells, requiring eight
read batches. Changing only `radius` from 8 to 12 produces
`25 × 14 × 25 = 8,750` cells and is rejected by the 8,000-cell limit. This
rejection was reproduced against the live server.

The suggested recovery is to change `coarse`, shrink the box, or scan a wing.
`coarse:2` samples every second coordinate on all three axes. It fits the
budget but can miss one-block walls, posts, doors, or hazards between samples.
The implementation correctly labels coarse bounds provisional; that makes
coarse scans useful for an overview, not proof that a building site is clear.

`structure` accepts a square horizontal radius rather than an arbitrary
rectangular volume. `probe` supports rectangles, but returns reconstruction
data rather than the same compact structure-oriented result. A user task about
two adjacent buildings often needs an elongated area, making this distinction
unhelpful for the agent.

### 5. Detailed output is expensive and depends on client handling

The 1,089-column heightmap's default structured result was about **1.1k JSON
characters**. `detail:true` grew it to **68.5k characters**. These are character
counts, not measured model token usage.

[`server-pack.ts`](../src/server-pack.ts) warns and omits oversized serialized
data from text content, but still returns it in `structuredContent`. The detail
call's text contained a size warning instead of its columns. A client consuming
only text cannot use those coordinates; a client exposing structured content
receives a large payload. The actual model cost depends on the harness.

`probe` is valuable for schematic export and exact readback, but exporting
voxels, regions, and grouped cell coordinates is usually more information than
the model needs to choose a nearby building site.

### 6. Guidance partly reflects the previous implementation

At this evaluation's baseline, the now-retired scan specification described the
old command-per-cell, palette-search architecture. Scans already used the
scripting API and preserved states. At that time,
[`scan-limits.ts`](../src/utils/constants/scan-limits.ts) retained the old cost
explanation and an unused total-probe constant. The renderer's header described
flood-filled rooms, while its implementation used bounding-box interiors.

The active build skill recommends a heightmap followed by center/corner height
queries. That provides a useful basic check, but does not define a bounded
procedure for selecting one existing house, finding an adjacent lot, or deciding
when investigation is complete. Update this guidance with the eventual tool
contract so it does not encourage redundant reads.

## Recommended changes, in order

1. **Add a placement-oriented survey and exact site check.** These can be
   `scan` actions backed by a shared reader, rather than more overlapping tools.
   Accept a center/player/crosshair anchor, requested footprint and height,
   preferred side, and setback. Return separately identified structure
   candidates, labelled bounds, possible entrances with evidence, terrain
   obstacles, and a short ranked list of sites with coordinates and rejection
   reasons. Keep the annotated image as supporting evidence.
2. **Make uncertainty explicit.** Distinguish wall footprint from roof overhang
   and observed blocks from inferred structure membership. Connected components
   are a useful starting point, but paths/fences can connect buildings and
   detached roof details can split them. Combine seed selection, geometry,
   material evidence, and targeted refinement; retain ambiguity when unresolved.
   Natural-material buildings and vegetation prevent material names alone from
   being a reliable classifier.
3. **Validate only the chosen site at full resolution.** Check the foundation
   support and required three-dimensional envelope, including roof overhang,
   clearance, and entrance access. Return `clear`, `blocked`, or `unknown` with
   decisive coordinates. Missing/coarse samples cannot certify clearance.
   Preserve the existing house as an exclusion region. Recheck the site before
   writing if the observation is stale or the world has changed.
4. **Reuse observations and loaded regions.** Return a snapshot handle with
   dimension, bounds, resolution, coverage, and capture time/tick range. Allow
   new views and summaries without re-reading. Use bounded lifetime and size,
   invalidate on known mutations, and refresh before building because external
   player changes can bypass bridge invalidation. Reuse a scoped region-loading
   lease or test readiness instead of paying a fixed wait for every scan.
5. **Move budget management into the tools.** Support rectangular bounds,
   bounded tiled reads, selective refinement, and batched point queries.
   Return the sampled extent and omissions rather than making the model discover
   valid parameter combinations through errors. Any native bulk-region scan
   should yield across ticks and retain watchdog/work limits.
6. **Tighten output and guidance.** Return compact numerical site summaries and
   coverage by default; keep voxel exports explicitly requested. Shorten the
   large scan description and retire the obsolete spec. Add a workflow stopping
   rule: once the anchor is resolved and the proposed volume is checked, build;
   use further images only to resolve a specific remaining uncertainty.

The intended normal workflow is **survey → select/check site → build → verify**.
Resolving ambiguous buildings may require refinement. A useful initial target
is at most three observation tool calls before building in the simple fixture;
this is a proposed acceptance target, not a measured improvement.

The existing `block_query`, `scan probe`, and multi-view renderer remain useful
primitives. `look` is useful for identifying a crosshair target or checking a
human viewpoint, but its image does not replace numerical site clearance.
On the restricted gameplay endpoint, `observe image:false` provides sampled
perception for named characters; it does not expose the unrestricted builder
survey and must retain its visibility/access restrictions.

## Acceptance evaluation for an implementation

Compare the same model and prompt before and after changes. Record observation
tool calls, repeated area reads, block/ray counts, response bytes, actual token
usage where available, tool wall time, reasoning wall time, and total time to
first successful placement. Separately assert correct target selection, requested
setback, supported foundation, checked clearance, zero unknown cells in the
chosen envelope, and unchanged blocks in the neighboring house.

Cover a single house, two separated houses, buildings joined by a path/fence,
a nearby tree, a stone/dirt house, water and cliffs, roof overhang, tall buildings,
unloaded chunks, scan-boundary clipping, coarse-grid offsets, multiple players,
and a site that changes after inspection. Correctly abstaining on an ambiguous
or incompletely loaded site is preferable to reporting it clear.

## Reproduction

Run only in the disposable skill stack. The clone below deliberately changes
the fixture, including part of its pond.

```sh
.agents/skills/local-test-world/scripts/bds.sh up --scene
bun .agents/skills/local-test-world/scripts/call.ts scan '{"action":"heightmap","x":-10,"z":-8,"x2":22,"z2":24}' --label terrain
bun .agents/skills/local-test-world/scripts/call.ts scan '{"action":"structure","x":4,"y":-57,"z":3,"radius":7,"up":6,"down":5}' --label house
bun .agents/skills/local-test-world/scripts/call.ts scan '{"action":"structure","x":8,"y":-57,"z":7,"radius":12,"up":6,"down":5}' --label house-tree
bun .agents/skills/local-test-world/scripts/call.ts execute_command '{"command":"clone -1 -61 -1 9 -53 7 11 -61 -1"}'
bun .agents/skills/local-test-world/scripts/call.ts scan '{"action":"structure","x":10,"y":-57,"z":3,"radius":12,"up":6,"down":5,"views":["iso","top"]}' --label two-houses
.agents/skills/local-test-world/scripts/bds.sh down
```

Focused existing checks: `bun test tests/scan.test.ts tests/look.test.ts tests/render.test.ts tests/block-query.test.ts`
— **53 passed, 0 failed**, 587 assertions. These validate current primitives;
they do not yet test a model choosing a building site beside an existing house.

## Team review: simplify or redesign?

Three independent reviewers examined the public interface, acquisition/rendering
architecture, and tests/evaluation strategy. The coordinator also checked schema
registration and the history of state-preservation and payload fixes. This
follow-up was a design review with synthetic fault reproductions; it did not
repeat the live-server benchmark or implement a replacement.

**Decision: redesign the public scan contract and its orchestration, while
retaining and repairing the existing read, rendering, and export components.**
Simply adding more actions to today's flat schema would compound its complexity.
A clean-slate rewrite of the entire stack is not justified by the evidence.

| Approach                                                                   | Assessment                                                                                                                                                                        |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shorten descriptions and add survey/site flags to the current interface    | Some immediate benefit, but preserves overloaded coordinates, mixed outputs, and acquisition-driven choices. Insufficient as the main direction.                                  |
| Replace the interface and orchestration; reuse the lower layers            | Recommended. Gives the model task-oriented operations while retaining working block-state, image, and export behavior.                                                            |
| Rewrite the bridge, block readers, renderers, and export code from scratch | High regression exposure with no demonstrated benefit over the previous option. Revisit only if measurements isolate a backend bottleneck that cannot be addressed incrementally. |

### Additional confirmed problems

These synthetic reproductions exercised the current code with controlled World
responses. They confirm implementation behavior, not its frequency in live use.

1. **Partial coordinates select the wrong location.** A `structure` request with
   `x:1000,z:1000` and omitted `y` succeeded by using a player at `(10,64,20)`.
   With radius 2, up 1, and down 0, all 50 reads occurred at
   `x:8..12,y:64..65,z:18..22`. `resolveCenter` silently ignores incomplete explicit
   coordinates. Reject incomplete targets, or expose a documented surface-based
   target form; never silently substitute another location.
2. **Retrying a scan duplicates accumulated results.** For a 600-cell probe,
   the first 512-cell batch succeeded and the next failed once. Retrying the
   sweep returned `success:true,cells:600,matched:1112` and 1,112 exported positions.
   A 300-column heightmap similarly returned 556 columns with only 300 unique
   coordinates. The arrays/counters are outside the loading helper's retry
   closure. Accumulate per attempt or retry only missing batches and reconcile
   by coordinate before publishing results.
3. **Unknown cells lose their identity in images and architectural analysis.**
   In a 125-cell shell fixture, replacing one known-air wall aperture with an
   unread cell produced the same PNG and heuristic analysis. The response's
   unknown count and warning correctly changed. The renderer receives only
   non-air cells, so it cannot distinguish those two cases. Carry coverage into
   rendering and interpretation, and never derive clearance from their apparent
   empty space.

Relevant locations: `scan.ts` around lines 708–747 (target resolution),
948–967 and 1067–1107 (retry accumulators), and 542–550 (render input);
`ensure-loaded.ts` around lines 122–142 (retry loop). Missing heightmap replies
also need reconciliation against requested coordinates, as already done for
voxel reads. These are baseline issues to fix regardless of the API decision.

Code inspection also found that player-relative targeting does not carry a
dimension through to acquisition, while the pack's readers use the Overworld.
Make the supported dimension explicit and reject unsupported targets; adding
cross-dimension support is a separate change, not an assumption a new interface
should make.

### What the simplified interface should do

The preferred candidate is one `scan` tool with three strictly separated
operations. This is a proposed contract, not a new callable API:

| Operation       | User question                                   | Essential inputs                                                                                 | Essential output                                                                                               |
| --------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `survey`        | What is nearby, and where might this build fit? | Explicit point/bounds/named-player target; bounded extent; optional desired footprint and height | Separate structure candidates, obstacles, suggested sites, labelled overview, coverage and evidence references |
| `inspect`       | What exactly is this selected object or region? | Candidate/snapshot reference or explicit bounds; requested view/cut                              | Focused measurements and images; observed versus inferred bounds; remaining uncertainty                        |
| `validate_site` | Does this proposed building fit here?           | Exact proposed envelope, support/clearance requirements, setback and protected regions           | `clear`, `blocked`, or `unknown`; obstruction/support evidence and coordinates; capture interval               |

The site checker should return `blocked` as a successful answer to a valid
query, not a tool-execution failure. `clear` means the specified requirements
were satisfied by complete observations during the stated capture interval;
it is not a reservation or guarantee against later world edits.

Each operation needs its own required fields and strict validation. Coordinates
must have one meaning in each target form. Named-player selection must be
explicit when several players could be intended. Avoid a generic untyped
`params` object that forces an extra describe call before a simple scan.

This requires schema/registration work: the current `InputSchema` interface
and `SchemaToZodConverter` expose properties and required fields, and the server
wraps them in `z.object`. They do not currently express complete operation-specific
unions. The published tool schema and runtime validator must agree.

The reviewers agreed on this separation of responsibilities, but not that one
tool name is inherently better than two focused tools. Compare the compact
three-operation tool against a `survey`/`check_site` split if discovery remains
confusing. Fewer tool names are not themselves a success metric.

Move exact point/column/bounded-read functions toward `block_query`, and
schematic capture/export toward `schematic` or a dedicated export operation.
Those capabilities must remain available for detailed verification and copying;
removing their options from ordinary inspection should not remove their behavior.
Keep `look` for viewpoint inspection and target identification. Delegate tool
sequencing to the existing `sequence` tool rather than retaining another scan-only
sequence mode. Keep ASCII and per-level plans as explicit advanced representations,
with images and compact numerical facts as the normal inspection output.

Do not require perfect house recognition before the first useful release.
Conservative occupied regions, explicit anchor selection, uncertain component
boundaries, and exact site checks can provide value while segmentation improves.
An uncertain “house” label must not permit writes into observed neighboring blocks.

### Reuse boundary and migration

Separate acquisition, normalized observations, interpretation, rendering, and
export. The public handler should coordinate those components instead of
combining all five responsibilities in one action switch.

```mermaid
flowchart LR
    A[New task-oriented scan contract] --> B[Shared bounded acquisition]
    B --> C[Observation with coverage and capture interval]
    C --> D[Structure candidates and site checks]
    C --> E[Existing renderers with coverage support]
    C --> F[Existing state-preserving export]
```

Retain the pack's block/state reads, bounded bridge transport, camera geometry,
PNG and multi-view rendering, cutaways, and permutation-aware schematic encoding.
These already have useful unit and real-Bedrock regression evidence. Existing
image-first defaults and opt-in heuristics are good decisions to preserve.

Extract the shared reader and fix targeting, retries, and coverage first. Build
the replacement facade over it, then add conservative site analysis and reusable
observations. A retained observation is not an atomic snapshot: multi-batch reads
span time. Track world generation/identity, dimension, capture interval,
resolution, coverage, lifetime, and memory bounds. Reusing an image is different
from trusting old clearance after a player has modified the site.

Migrate active skills, README/examples, sequence callers, exact verification,
schematic-copy callers, and tests together. The repository has precedent for
deliberate breaking tool consolidation. If external clients need a transition,
use a time-bounded compatibility adapter; do not permanently advertise both
complete interfaces to the agent. Preserve states, known-air clearing,
unknown-cell preservation, structured results, image content, and restricted
endpoint permissions through the migration.

### Decision gates before replacing the default

- **Baseline fixes:** regression tests for the three confirmed reproductions,
  missing/duplicate/out-of-range replies, strict targets, and partial coverage.
- **Behavior preservation:** exact state/air/unknown export round trips,
  multi-view/cutaway rendering, sequence results, cancellation/cleanup, and
  restricted endpoint access continue to pass.
- **Site correctness:** independent fixture/block checks establish correct
  anchor selection, setback, support, envelope clearance, and unchanged neighbor
  blocks. Include every coarse-grid offset, clipped bounds, unloading, and an
  obstruction inserted after the survey. Zero false-clear decisions in the
  deterministic fixtures; ambiguity refines or remains unknown.
- **Agent usability:** compare current behavior, a low-cost baseline with fixed
  guidance/correctness, and the proposed interface over the same reader. The
  lightweight baseline prevents crediting API redesign for improvements obtainable
  through better instructions alone.
- **Performance attribution:** measure tool time and model reasoning separately.
  If acquisition still dominates after fewer calls and reused observations,
  evaluate a bounded native region-read improvement separately before considering
  broader engine replacement.

A minimal paired pilot for the current versus redesigned workflow is five
scenes × three fresh repetitions × two variants = **30 agent task runs**. Use
the same model/harness, fixed house template, reset world, permissions, and
construction operation. Add the fixed-guidance baseline as a third variant
(45 runs total) before making a strong redesign claim. Scenes: one house;
two houses plus tree; houses joined by a fence/path; natural-material house
with overhang; water/cliff/obstacle site. Count failed and abstained attempts.

Measure time to first correctly placed foundation and successful completion,
observation calls, repeated sampled coordinates, actual reads, response bytes,
tokens where available, and schema/discovery overhead. Exercise text-only and
image-capable result consumption. Essential coordinates, coverage, and decisions
must survive text-size truncation. Judge placements using independent ground
truth, not the proposed tool's own `clear` response.

This pilot has **not been run**. The current evidence justifies the interface
direction and targeted repairs; it does not establish an end-to-end speedup or
justify replacing the entire acquisition/rendering engine.

## Implemented follow-up — 2026-10-04

Implemented with three parallel workers and independent cross-review, retaining
existing pack read primitives and renderers. The public scan interface now has
three strict actions (`survey`, `inspect`, `validate_site`). Exact reads moved
to `block_query.read`; state-preserving exports moved to `schematic.capture`.
README, active build/verification skills, sequence callers and regression
fixtures were migrated together. See [the current API](tools.md#terrain-inspection).

The shared reader tries loaded blocks immediately, then retries only missing
coordinates under a scoped temporary lease. It reconciles missing, malformed
and conflicting replies conservatively, stops failed transport passes early,
and never manufactures missing non-air permutation states. Unknown voxels have
an explicit visual mask. Factual plans retain the whole requested volume.
Long thin volumes cannot inflate the isometric canvas without a bound.

Survey groups connected construction/vegetation/terrain surfaces, labels them
on a map and returns at most five unvalidated footprint proposals. Validation
checks every required air/support cell plus exclusions and setback using a
fresh read. Its required-cell coverage is distinguished from coverage of the
enclosing read box. Snapshots are historical, caller/world scoped, limited to
16 entries / 131,072 cells, and expire after 30 seconds. Cached views never
substitute for current validation. Player targeting verifies dimension and
location from the same pack query; partial coordinates never select a player.

### Measured tool response times

On the same real BDS version and loaded standard scene, repeated the original
bounds with one default image. Three repetitions per operation:

| Operation                | Baseline median | New median | New individual calls    |
| ------------------------ | --------------- | ---------- | ----------------------- |
| 1,089-column surface map | 2.282 s         | 1.210 s    | 1.205 / 1.210 / 1.241 s |
| 2,700-cell house volume  | 2.528 s         | 1.399 s    | 1.343 / 1.399 / 1.406 s |

These local tool timings are about 47% and 45% lower respectively. They include
the redesigned response and rendering, but no model reasoning. Measurements
are in `/tmp/mc-scan-v2-benchmark.json`; prior measurements remain in
`/tmp/mc-terrain-evaluation/`. They are a small local comparison, not the paired
agent-usability pilot proposed above.

### Real-world workflow evidence

`tests/bds/scan-v2.ts` passes all seven groups against the real pack. It clones
a second house beside the scene house, separates both houses from a tree,
chooses a north lot from the returned proposals, validates it, and builds a
9×9×6 cabin. It compares the original neighbor's complete block/state export
before and after construction and finds no changes. An older empty-site
snapshot stays explicitly historical while a fresh site check reports the
new construction as blocked. The fixture restores all edited blocks.

The final run measured survey at 1.145 s, site validation at 0.322 s, and cached
survey rendering at 0.037 s with zero new block reads. These are single-run
workflow observations, not direct comparisons with the larger baseline box.
Images were opened to inspect candidate/site labels and the finished scene.
Evidence is in `/tmp/mc-scan-v2/`. The fixture is included in the full Docker BDS
runner after its standard scene setup.

The migrated `tests/bds/evaluation-regressions.ts` passes nine groups on a fresh scene,
including exact state/air copies, strict input rejection, snapshot reuse,
cutaways and image/text/plans output. Its 3,150-cell inspect took 1.55–1.66 s across acceptance runs with
seven block-read batches. The much older 15.808 s value printed by that fixture
is historical and is not the baseline used in the table above.

Live fixtures require scene isolation: running the regression suite after the
neighbor-building fixture found three roaming scene mobs where four were
expected. Its block/state checks still passed. The neighbor fixture restores
blocks, not roaming entities; rebuild the standard scene before another suite
that expects the original mobs. The regression suite was rerun from a clean scene.

Connected buildings/pathways and natural-material roofs remain ambiguous
surface groups, with explicit warnings. Site checking is conservative and
requires known full-block support; unfamiliar support materials can be rejected.
The API currently supports the Overworld only. No claim of end-to-end model
speedup is made: the proposed paired agent pilot remains unrun.

Final automated validation: **697 tests pass, zero failures** across 41 files;
source and test typechecks, typed lint, format checks and TypeScript build pass.
The behavior pack was rebuilt and its installed checksum matched the committed
compiler output. Real entity/player checks also pass eight groups, including
same-tick explicit player targeting and scan image models. Rendered images were
opened for visual review. The disposable local stack is removed after testing.
