# Tool performance

Baseline measured on 2026-10-04 at revision
`82a5fa302693d99bdaa692828ed54d3ec882b42d`; the follow-up measures the working-tree
changes described below on the same machine, Bedrock version and scene.

## Bridge and pack optimizations (2026-12-12)

### Isometric rendering workers

Run `bun tests/render-performance.ts` to compare direct rendering with the
worker pool. The fixture checks identical image bytes for every frame and
measures when a concurrent 1 ms timer gets to run. On Bun 1.4.5, after one
warmup and five samples, four 32³ isometric views took a median 103.0 ms
directly and 107.8 ms in the pool. Median timer latency fell from 103.1 ms
to 1.2 ms. One view took 29.3 ms directly and 30.1 ms in the pool, with
timer latency falling from 29.3 ms to 1.1 ms. Cold worker startup is excluded.

The bridge offloads packed scans when cell count times isometric view count
reaches 8,192. Smaller workloads, text and top-only views stay synchronous.
Two workers serve up to eight queued requests and expire after 30 seconds
idle. Cancellation removes waiting jobs and discards late replies. A running
frame finishes before the worker accepts another job.

Concurrent inspections of the same authorized snapshot, ordered views and
cut height share one in-flight frame. Subscribers cancel independently.
Completed images are not cached. On the same synthetic 32³ stone input,
eight simultaneous four-view renders took a median 428.7 ms independently
and 108.0 ms with sharing. The benchmark checks byte equality on every call.

### Sparse volume reads

For eligible, loaded volumes, the pack can return a base permutation and up
to 64 indexed exceptions. A strict native filter checks the entire volume.
The bridge validates the complete response before recording coverage. Dense
regions and unsupported filters retain the ordinary slice path. Every new
scan performs a fresh read.

In the disposable Bedrock region fixture, one rotated log in 8,192 cells
took one request (202 ms) and one stone in air took one (214 ms). The
previous runs used four requests each (940 and 745 ms respectively).
These are individual observations subject to tick variation.

### Adaptive volume scheduling

On the same disposable flat scene, one warmup and five timed calls per
scenario measured a mixed 32³ median of 2,652 ms before this change and
2,515 ms afterward. Uniform air still used one native request (205 ms and
190 ms respectively). These are local measurements with tick variation.

After a complete mixed scan, the bridge can start the ordinary slice window
immediately for the next eight reads of those bounds by the same principal.
A one-minute timeout, a potentially mutating bridge task, a world change or
a single-material result restores the initial proof. At most 128 hints live
per connection. No block data is reused across reads.

### Shared queries, packed rendering and guarded views

The read benchmarks compare `464290c` with the six-phase update on the
disposable Bedrock 1.26.70.3 flat scene. Each row uses one warmup and three
timed samples from `tests/bds/tool-performance.ts`. Small differences include
server tick and host variation.

| Workload                       | Baseline median | Updated median |
| ------------------------------ | --------------: | -------------: |
| Loaded 32³ air, RLE            |        2,306 ms |         196 ms |
| Loaded 32³ mixed scene         |        2,538 ms |       2,749 ms |
| Default distance, low quality  |        1,393 ms |       1,313 ms |
| Default distance, high quality |        2,661 ms |       2,640 ms |

A uniform volume took one request. The mixed volume still needed 16 slices
and waited for the first reply before starting the remaining window. The
native regression fixture checks a single different corner and two axes of
the same log type. A fully unloaded air volume took two region requests
with loading in between. Partial recovery retained the 512 known cells and
retried the other 7,680.

A separate preloaded fixed camera at (16, -57, 16), distance 8, low quality,
yaw 0 and pitch 45 took a median 745 ms before guarded views and 568 ms after
(four timed calls per version, following the scheduling update). Wider and
higher quality frames keep the original readiness probe because repeating
the guard on those workloads increased elapsed time in the prototype.

A synthetic 32³ stone snapshot on Bun 1.4.5 took a median 3.3 ms for text,
12.8 ms for top-down, 32.1 ms for one isometric image and 105.8 ms for four
isometric views. Corresponding pre-refactor medians were 8.3, 22.9, 49.9
and 166.5 ms. Each used five timed historical renders after a warmup.
These timings exclude world acquisition. No snapshot rendering issued
additional world reads.

### Irregular scans and fragmented builds

These medians compare `00626e8` with the updated bridge and pack. Planning
uses Bun 1.4.5 with two warmups. Placement and reads use the disposable
Bedrock 1.26.70.3 flat world with one warmup. Timings include validation.

| Workload                            | Samples | Baseline |  Updated |
| ----------------------------------- | ------: | -------: | -------: |
| Plan 32³ stripes, 32 fills          |       9 | 29.39 ms | 12.17 ms |
| Plan 32³ checkerboard, 32,768 fills |       9 | 41.94 ms | 15.61 ms |
| Place 16×4×16 checkerboard          |       3 | 3,681 ms | 1,404 ms |
| Loaded 24³ air read, RLE            |       5 | 1,210 ms | 1,094 ms |
| Loaded 32³ air read, RLE            |       5 | 2,308 ms | 2,341 ms |

The pack divides a contiguous slice into at most five boxes in traversal
order. The existing strict air check applies to boxes of at least 128 cells.
For a fully loaded, empty 24³ cube, 384 cells still require individual reads.
The 32³ control already had aligned slices. Small timing differences include
tick variation. Sparse recovery still reads only the requested positions.

Candidate inspection estimates depth from the footprint and its one-column
margin. In the placement fixture, terrain below a raised platform previously
pushed the inspection over the 32,768-cell cap. The updated read returned
all 5,832 cells, including the 1,024 patterned blocks and 324 platform blocks.

Fragmented RLE uses a typed grid of permutation slots. Planning counts fills
without allocating write jobs. Packs advertising `smallWriteBatches` accept
up to 256 ordered writes of at most 16 cells each, with per-operation
receipts and cooperative tick checks. This cuts the 1,024-block fixture from
16 write requests to four. Larger fills and older packs retain the 64-operation
limit. Cancellation drains the current group before stopping. A missing
acknowledgement never authorizes replay.

An isolated experiment polled immediately after each successful result POST
for up to eight batches. The 24³ and 32³ medians were 1,085 and 2,396 ms.
Single reads took 184 ms versus 198 ms for the same build with ordinary
polling. There was no consistent gain, so the interval driver remains in
place. A regression test loses a write acknowledgement after the bridge
accepts it and verifies the follow-up read completes after reconnect.

Run the planning modes locally and the last two commands separately on the
disposable stack with the standard scene. The placement fixture restores its
saved region. Use the same benchmark sources for both revisions. On the
baseline, the final inspection fails after the placement timings are printed.

```sh
bun tests/bds/bridge-workloads.ts stripes
bun tests/bds/bridge-workloads.ts checker
bun tests/bds/fragmented-placement.ts
MC_PERF_FILTER='^(single-block|read-air-13824|read-air-32768)$' MC_PERF_SAMPLES=5 bun tests/bds/tool-performance.ts
```

### Transformed overlays, batch reads and region recovery

The rotated planning benchmark covers a 64³ stone box with a 32³ dirt overlay.
Both revisions produced 11 fills for 262,144 unique cells. With immediate
simulated registry lookups, the median fell from 431.94 ms on `1c8a36b` to
0.38 ms on Bun 1.4.5. Run `bun tests/bds/bridge-workloads.ts rotated` using the
same benchmark file on both revisions. It warms up once and measures seven plans.

The following client medians use the same baseline and disposable Bedrock
1.26.70.3 flat worlds. Each case used one warmup. The batch comparison covers
the same 12 locations read serially with `get` and together with `get_many`.
The plan uses six distinct materials with a warm registry. The search covers
a loaded 16³ air volume. The 32³ air read uses RLE.

| Workload                   | Samples per version | Baseline |  Updated |
| -------------------------- | ------------------- | -------: | -------: |
| Twelve scattered positions | 3 serial, 5 batched | 2,358 ms |   203 ms |
| Repeated rotated plan      | 5                   |   396 ms |     4 ms |
| Find stone                 | 5                   |   260 ms |   200 ms |
| Loaded 32³ air read        | 3                   | 2,575 ms | 2,385 ms |
| Back-to-back single reads  | 15                  |   196 ms |   201 ms |

Short samples include game tick variation. Single reads were effectively flat.
The pack checks loaded rectangular slices of at least 128 cells with a native
filter excluding ordinary air. Only a confirmed empty result skips permutation
reads. Loaded searches of at least 128 cells use a native type filter and sort
matches in the original order. Both paths require strict chunk coverage and
fall back to per-cell reads on unavailable chunks or native errors.

In one [region fixture](../tests/bds/region-performance.ts) run per revision,
512 cells were already known and 7,680 needed recovery. The initial four
region reads were unchanged. Retry tasks fell from 15 to four. Total scan
request bytes fell from 247,908 to 1,882, excluding lease and readiness tasks,
responses and HTTP framing. End-to-end elapsed time was 2,113 ms and 1,831 ms.

Run these checks separately on the disposable stack with the standard scene.

```sh
MC_PERF_FILTER='^(single-block|get-many-12|plan-cached-defaults|read-air-32768)$' bun tests/bds/tool-performance.ts
bun tests/bds/region-performance.ts
```

### Recovering the next block read

With `readDispatch`, the last result acknowledgement can carry the next
batch of block queries. An earlier prototype lost the batch if the reply
was dropped. The bridge now keeps one generation-scoped dispatch available
for recovery. The lost-reply test discards the HTTP response, re-registers
the same pack, retries the completed results and checks the next poll for
the original dispatch ID. Commands remain on the normal poll path.

On the disposable flat scene, one warmup and five timed calls per scenario
in `tests/bds/tool-performance.ts` measured these end-to-end medians.

| Workload            | Separate poll | With follow-up reads |
| ------------------- | ------------: | -------------------: |
| Single block        |        205 ms |               102 ms |
| Loaded 32³ air, RLE |        201 ms |               103 ms |
| Loaded 32³ mixed    |      2,470 ms |             2,366 ms |

The shortcut targets back-to-back requests. Isolated reads after an idle
period still start with a poll. The smaller difference on mixed volumes
includes host and tick variation.

### Concurrent exports, loaded cameras and packed grids

With region reads available, concurrent `block_query.read` and
`schematic.capture` calls can share one queued scan if the world, authenticated
role, principal and normalized bounds match. Callers choose their own output
format and filter. Dispatch, a queued write or command, or a world change ends
the opportunity to join. There is no result cache. Cancelling the last caller
stops the scan and drains cleanup. Inspection, site checks and checkpoint
verification always acquire fresh observations.

For fixed cameras, a successful readiness probe can avoid a temporary ticking
area. A failed or unsupported probe keeps the lease path. The pack computes
projection terms once per row and column and still casts every ray. Scene
queries check exact entity positions against the scan box before applying the
64-entity limit.

The following client medians compare `2efaf74` with this change on disposable
Bedrock 1.26.70.3 flat worlds. Each case used one warmup and three timed runs,
except single-block reads, which used 15 timed runs. The concurrent measurement
ends when all eight calls finish. Timings include game ticks and transport.

| Workload                                   | Baseline |  Updated |
| ------------------------------------------ | -------: | -------: |
| Eight simultaneous identical 16³ RLE reads | 2,896 ms |   348 ms |
| Preloaded fixed camera, low quality        | 1,216 ms |   794 ms |
| Preloaded fixed camera, high quality       | 2,515 ms | 2,138 ms |
| Back-to-back single-block reads            |   200 ms |   198 ms |

The single-block difference is within ordinary tick variation. In a separate
one-sample [concurrency run](../tests/bds/concurrent-performance.ts), pack
telemetry showed 16 region tasks for eight identical reads on the baseline and
two with sharing. The amount shared depends on when calls arrive.

Volume snapshots and checkpoints retain a palette and a 16-bit index per cell.
Site validation addresses this grid directly. Full exports build geometry
from private output slots and stop computing optional regions when the output
limit is exceeded. The RLE stream remains complete.

Local medians below cover processing after acquisition on Bun 1.4.5. Run the
same [benchmark](../tests/bds/bridge-workloads.ts) on each revision in separate
processes, with four warmups and nine timed samples. Use `validate-points` for
the baseline and `validate` for packed validation.

```sh
for mode in full fragmented validate-points validate; do
  bun tests/bds/bridge-workloads.ts "$mode"
done
```

| Local workload, 32³ cells | Baseline | Updated |
| ------------------------- | -------: | ------: |
| Solid full export         | 15.75 ms | 0.46 ms |
| Checkerboard full export  | 19.89 ms | 0.61 ms |
| Exact site validation     |  7.30 ms | 1.83 ms |

### Cold reads, guarded writes and command batches

The bridge keeps complete block permutations in a shared palette and uses
one 16-bit index per cell. Index zero represents an unknown cell. Exact
reads and captures can produce run-length encoding (RLE) directly.

Recovery keeps compact offsets for wholly unknown and untouched slices,
including slices skipped after a failed request. When the first slice of a
volume larger than four slices is entirely unloaded, the bridge drains
in-flight reads and requests a temporary ticking area before continuing.
For mixed slices with more than 512 missing cells, packs advertising
`regionRanges` accept sorted runs of relative offsets and lengths. The bridge
checks the echoed runs and index count before mapping any reply into a grid.
Small gaps and older packs use explicit coordinate batches. Known air and
previously observed states survive recovery. Failed lease removal
remains tracked for graceful shutdown. When a disconnected pack returns with
the same nonempty generation and world name, the bridge queues removal of its
orphaned temporary areas before accepting new work. It never resumes the old
operations. A different generation, an unidentified legacy pack or a bridge
restart cannot recover that in-memory ownership.

Packs advertising `guardedWrites` check all intersecting chunks and vertical
sections before starting a single batch. Ordinary guarded batches allow 64
operations and 32,768 blocks. The small-write limits above apply when negotiated.
Only an explicit `REGION_NOT_LOADED` response with no receipts permits
fallback to a temporary ticking area. A partial result or lost acknowledgement
cannot trigger this fallback. Longer builds and older packs keep the lease
path. Solid cubes use one fill, and hollow cubes use up to six disjoint fills.
Sequence preflight checks the inclusive volume and rotated height bounds.

These measurements compare revision `a52154c` and this change on disposable
Bedrock 1.26.70.3 flat worlds. The first four rows are client medians over
three runs. The final row is one elapsed time for 65 consecutive calls to
[the batch fixture](../tests/bds/batch-performance.ts).

| Workload                             | Baseline |  Updated |
| ------------------------------------ | -------: | -------: |
| Initially unloaded 32³ air read, RLE | 7,029 ms | 3,654 ms |
| Preloaded 32³ air read, RLE          | 2,844 ms | 2,919 ms |
| Initially unloaded 64×64 text survey | 2,497 ms | 2,105 ms |
| Preloaded 16-block diagonal line     |   785 ms |   182 ms |
| 65 single-command batches            |  74.26 s |  33.12 s |

Cold reads used 18 compact queries, down from 16 compact and 64 sparse
queries. The survey used 12 heightmap queries, down from 20. Each warm line
needed one pack task, down from four. A 100-command time query batch used
three job tasks, down from five. Timing varied across runs and showed no
consistent improvement for that batch or for preloaded reads. See
[command submission](jobs.md) for limits and recovery behavior.

Run each local workload in a separate Bun process. The measurements below
use nine samples after two warmups on Bun 1.4.5, with no network or game
ticks. The baseline used the corresponding point reader, cube optimizer
and receipt store at `a52154c`.

```sh
for mode in packed points cube cube-points receipts; do
  bun tests/bds/bridge-workloads.ts "$mode"
done
```

| Local workload                                                | Baseline median | Updated median |
| ------------------------------------------------------------- | --------------: | -------------: |
| Read and export 32³ identical stairs as RLE                   |        11.56 ms |        0.98 ms |
| Plan a solid 32³ cube                                         |        15.34 ms |       <0.01 ms |
| Start and complete 1,000 small operation receipts at capacity |        63.94 ms |        0.69 ms |

Four retained stair scans increased the reported JavaScript heap by about
9.0 MB on the baseline and 0.25 MB with packed indices after garbage
collection. This estimate depends on palette diversity and garbage
collection. It excludes other process memory. Receipt eviction now keeps a
running byte total and examines the oldest entries first.

### Scan admission and terrain analysis

The bridge reserves space for a scan **before** allocating its observation
array. Each World has two independent budgets, shared across controllers.

- Volume and surface scans of at most 4,096 cells or columns share 16,384
  units. This keeps space available for small requests during large scans.
- Larger volumes share 131,072 cells, enough for four maximum-size scans.

A scan holds its reservation through recovery and ticking-area cleanup.
Recovery reuses the reservation. Lease commands and single-block reads do
not acquire one. Completed observations pass to their callers, with separate
retention limits for snapshots and checkpoints. These budgets govern
in-progress cells, so actual memory also depends on the block states, other
tools and retained results.

All admitted scans and views share 64 weighted dispatch permits (eight until
[December 2026](#sixteen-slices-at-a-time)).
Region reads, surveys and camera views refill slots as batches complete,
up to sixteen outstanding batches per invocation. A transport failure stops
refills and skips pending slices that have yet to start. Running reads drain
before recovery. Packs advertising `compactReads` accept 512-column
heightmap slices with a palette and x-fastest offsets. Each costs two
permits. Mixed slices retry only missing columns by coordinate. Compact views
encode runs of empty sky while preserving glass flags and hit details.
Older packs retain explicit heightmap coordinates and full ray records.
The bridge retains the original ordering barriers between reads and writes.

`GET /api/status` exposes `performance.readAdmission`. The `smallScans`,
`largeScans` and `permits` pools report `capacity`, `inUse`, `waiting`,
`cancelled` and `waitMs`. Capacity and usage count cells, columns or weighted
permits. Waiting counts queued acquisitions and cancelled counts withdrawals
while queued. Wait times cover successful admissions, including immediate
ones. Counts, means and maxima are cumulative. Percentiles use up to 256
recent admissions. Neither allocation nor permit waiting contributes to
the per-task `queueMs`, which begins at bridge enqueue.

For a requested footprint, survey analysis scans each row once to find
consecutive stretches of level, known, natural ground. It counts consecutive
rows that support the full width at the same height, using scratch space
proportional to row width. Ranking, setback, exclusion and fresh site
validation rules remain unchanged.

### Planning, export and observation

The schematic planner preserves isolated cuboids and splits each contiguous
voxel run into at most five boxes. It merges adjacent pieces after transforms
and material resolution. Overlapping regions use coordinate
compression. The planner divides space at region boundaries, lets later
regions overwrite earlier ones, then expands the optimized rectangles to
world coordinates. After a transform or checkpoint material lookup, the planner
merges boxes again in destination axis order. Voxel inputs with more than one
run per four cells still use individual points. The schematic tool caches up to
512 successful runtime default lookups per connected world. Disconnects and
world changes clear the cache. Misses run up to sixteen at a time under the
shared permit budget.

Both exact read tools support [RLE-only export](tools.md) and keep the full
format by default. On a synthetic 4,096-cell stone cube, the serialized
`data.result` was 49,579 bytes in full format and 279 bytes with
`format:"rle"`. Material variation affects compression. The native region
fixture checks both forms against 4,624 cells, including stairs, doors, logs
and slabs. Both compact results fit inline and round-tripped through planning.

Image observations reuse the authorized head position, rotation and stable
character ID. The pack rechecks access for perception, and a fresh native
snapshot still follows rendering. A low-quality frame now uses five tasks
instead of eight. Text-only observations still use one. The pack also reads
only type IDs for `find`, compares common block states before sorting palette
keys and retains serialized task results for delivery and receipt retries.

### Reproducing the measurements

Compare the same benchmark file against revision `9cc51a2` and the updated
sources in separate Bun processes. The local measurements used Bun 1.4.5
on macOS ARM64. They exclude native world operations.

```sh
bun tests/bds/bridge-workloads.ts plan
bun tests/bds/bridge-workloads.ts queue
bun tests/bds/bridge-workloads.ts survey
```

| Workload                                                          | Baseline | Updated |
| ----------------------------------------------------------------- | -------: | ------: |
| One solid 100³ box, median of three plans                         | 1,368 ms | 0.37 ms |
| 64 maximum-volume reads waiting for a simulated pack, process RSS |  307 MiB |  40 MiB |
| 32×32 footprint on a level 64×64 surface, median of nine analyses |  95.3 ms |  3.2 ms |

Both planners produced 32 fills. The queue case uses a shared adapter and
samples resident memory after garbage collection while the first two pack
tasks are blocked. It bypasses HTTP controller limits. Each read subsequently
completes with full coverage. The survey timings isolate site analysis.

The disposable Bedrock 1.26.70.3 stack used an emulated amd64 server and
the Bun 1.4.4 bridge image. Over five measured low-quality image observations
after a warmup on flat terrain, median client time fell from 1,636 to
1,007 ms. The saved warmup frames matched byte for byte.
With `MC_SHARED_LEVELS=1,4 MC_SHARED_SAMPLES=2`, the
`tests/bds/shared-performance.ts` fixture recorded 2.71 and 3.03 completed
4,096-cell reads per second at four controllers, respectively. The slowest
single-block query during four concurrent maximum reads took 656 and 654 ms.
A separate eight-controller run exercised both cell queues and all permits
returned to idle. These short runs check progress and correctness. They do
not establish production throughput or tail latency.

### Layered schematics, compact reads and command batches

The following comparisons use revision `b34c8a4` as the baseline. Run the
same version of the layered fixture in a separate Bun process for each build.
On macOS ARM64 with Bun 1.4.5, a 100³ schematic split into two equal runs
of stone and dirt took 872 ms on the baseline and 0.40 ms with the update
(median of three plans after warmup). Peak process RSS dropped from 476 MiB
to 23 MiB. Both plans
covered one million cells with 32 fills. Fragmented inputs can save less.

On the disposable Bedrock 1.26.70.3 flat scene, the same three workloads
ran on both builds after a warmup. These are median client times over five
samples per workload on an emulated amd64 server. They are local estimates
and include bridge and game tick latency.

| Workload                  | Baseline |  Updated |
| ------------------------- | -------: | -------: |
| 4,096-column text survey  | 1,758 ms | 1,246 ms |
| High-quality view         | 2,796 ms | 2,519 ms |
| Batch of 100 time queries | 1,485 ms | 1,046 ms |

```sh
bun tests/bds/bridge-workloads.ts layers
# Run the following separately on the disposable stack with the standard scene.
MC_PERF_SAMPLES=5 MC_PERF_FILTER='^(survey-4096-text|look-high|batch-100-time-queries)$' bun tests/bds/tool-performance.ts
bun tests/bds/concurrent-performance.ts
bun tests/bds/batch-performance.ts
```

The concurrency fixture checks that a single-block query finishes before
each larger read, survey and view. The batch fixture exercises job history
eviction and long command uploads. Batches request detailed receipts only
for 25 commands or fewer and skip cancellation once the outcome is known.
See [streaming jobs](jobs.md) for completion notifications and retention.

## Shared-agent optimization design (2026-10-22)

The third pass targets work shared by all MCP callers. Scheduling, transport,
and validation reviews refined the original proposal before implementation:

- Keep native task execution serial. Bound each dispatched batch by estimated
  work (budget 80; at most two full region slices), rotate controllers within
  read-only segments, and retain FIFO priority
  after one second. Reads never pass mutation barriers. Native calls remain
  indivisible; these are admission estimates rather than CPU guarantees.
- Share eight weighted read permits per World adapter. A 512-cell scan,
  256-column surface batch, or 2,048-ray view costs one permit; a 2,048-cell region
  slice costs four. Each call still drains its four-request window on failure
  or cancellation. Queued admissions are cancellable and rotate controllers. This bounds admitted
  work, not all waiting caller memory. Existing task `queueMs` starts at bridge
  enqueue and excludes permit waiting; tool/client latency includes that wait.
- Advertise `regionReads` before using `scan_region`. Requests carry normalized
  bounds, linear offset and count; responses carry a palette of complete block
  states and indices in x/z/y order. Index -1 means unknown, while air has an
  ordinary palette entry. Slices contain at most 2,048 cells and regions at most
  32,768 cells. Recovery uses compact slices for wholly missing regions
  and sparse requests for gaps among known cells. Older packs retain the old path. Fresh reads span multiple
  ticks and do not promise an atomic world snapshot.
- Share the native readiness check between write loading and scan recovery.
  Explicit readiness skips the 800 ms fallback; unknown, unsupported, failed,
  and unloaded probes retain it. Read lease acquisition and cleanup drain
  outside caller cancellation, including uncertain acquisition outcomes.
- Increase exact-result pages to at most 16,384 characters and 32,768 bytes of
  serialized `TextResourceContents` (excluding the outer JSON-RPC wrapper).
  Unicode boundaries and next offsets remain exact. Under retention pressure,
  an incoming principal replaces its own oldest result first. Global 16-entry,
  32 MiB and five-minute limits remain; this is not a per-controller quota.

Decoupled pack execution was rejected for this pass because it would require
new ordering, generation, execution and receipt guarantees. Selective result
queries and approximate response-byte telemetry were deferred; existing exact
result contracts and metric meanings remain. A lower task count by itself does
not prove fewer polling cycles: weighted dispatch and end-to-end measurements
must be considered together.

Fairness governs admission order, not equal completion latency. A waiting heavy
request reserves its next turn, which can temporarily leave permits unused;
aged tasks override controller rotation. Once dispatched, a native task cannot
be preempted by a newly arriving request.

The new `tests/bds/shared-performance.ts` fixture uses independent application
controllers at 1/4/8/16 concurrent reads, then each level of large reads plus
one separate cheap-read controller. It checkpoints and restores its volume,
checks exact results, and records individual latency, retrieval cost, CPU
counters and bridge telemetry. All clients share one authenticated admin
principal; it does not measure simulated-player behavior or different-principal
retention fairness. The latter has dedicated unit tests.

```sh
MC_SHARED_OUTPUT=/tmp/mc-shared-team-baseline bun tests/bds/shared-performance.ts
# Deploy both the candidate bridge and compiled pack before the second run.
MC_SHARED_OUTPUT=/tmp/mc-shared-team-candidate bun tests/bds/shared-performance.ts
```

### Dispatch tuning

An exploratory budget of 40 admitted only one full compact region slice per
poll. In three measured calls it did not improve the loaded-volume baseline
(5.178 s versus 5.037 s), and high-quality look was slower (6.379 s versus
5.004 s). Those exploratory runs are not the final comparison. The final
candidate uses a budget of 80 with the same eight weighted admission permits,
allowing two full slices per poll. All mutations and opaque commands
retain the twenty-task count limit: limiting ordered writes would add polls
without letting reads pass those barriers. Each native view batch uses one permit
per 2,048 rays. The earlier 1,024-ray weighting limited a normal look call to
two roughly 4,000-ray batches; seven measured high-quality calls had a median
of 5.541 s versus the 5.004 s baseline. The 2,048-ray weighting restores the
existing four-batch window while limiting all callers together to four full
view batches. Already-dispatched view work can still delay newly arriving
cheap reads; this tuning preserves the historical single-caller window rather
than promising preemption. Weighting by 128 rays was rejected during code review
because normal batches would monopolize admission.

The first budget-80 run also exposed a result-delivery delay: compact region
slices were missing from the pack's expensive-task flush policy. Completed
prefixes now flush before region slices larger than 512 cells, while small
slices remain grouped. This is covered by a regression that holds a large
region task open and observes delivery of the preceding cheap result. The
intermediate shared-controller run was stopped and its disposable world reset;
partial evidence remains in `/tmp/mc-shared-team-candidate/results.json`.

Exploratory reports are `/tmp/mc-perf-team-budget40/results.json` and
`/tmp/mc-perf-team-candidate/results.json`. Final measurements below use a reset
flat scene and the final bridge/pack configuration.

### Sixteen slices at a time

On 2026-12-26 the limits rose from two full region slices per poll to sixteen,
which is a whole maximum-size scan. About 90% of a large scan was waiting:
every exchange with the pack takes about two ticks whatever it carries, while
reading a block takes 5 to 10 µs. Bedrock 1.26.71.1 ran without players under
amd64 emulation on macOS ARM64. Loads ran back to back for nine seconds each
while another client sent single-block queries. Those take about 160 ms
without a load. Times are medians, and those of small calls median / 95%:

| Load                    |   Before |    After | Small calls before | Small calls after |
| ----------------------- | -------: | -------: | -----------------: | ----------------: |
| One scan of 32x32x32    | 4,059 ms |   987 ms |       252 / 420 ms |      876 / 960 ms |
| Four such scans at once |   14.9 s |    3.6 s |       264 / 306 ms |      760 / 921 ms |
| Survey of 64x64         | 1,355 ms |   753 ms |       379 / 599 ms |      730 / 853 ms |
| High-quality picture    | 2,661 ms | 2,532 ms |       184 / 837 ms |      183 / 791 ms |

Tick intervals did not change (95% within 72 to 77 ms), because the pack limits
its own work per tick. The price is that others wait longer during a scan.

- Pictures keep their old share. With the higher one they were 9% faster, and
  the slowest small calls took 1.4 s.
- While agents act, scans keep to two slices. Without that, a hunter whose
  decisions take 300 ms needed 9.9 s instead of 6.6 s to its first hit during
  four scans, and 6.8 s instead of 6.4 s during one. With it, the times are the
  old ones or better.

`blood/parity/load-real.ts` repeats this. These are short runs on one machine.

### Shared-agent measurements

The same-host comparison uses baseline `c5df6df` and candidate `abe9854` on
Bedrock 1.26.52.3 (build 51798919), Bun 1.4.4 and macOS ARM64 with amd64 BDS
emulation. Each isolated workload has one warmup and seven measured calls;
values below are medians. Block workloads are unaffected by the subsequent
view-only 2,048-ray tuning. Both runs use a reset, preloaded flat scene with no
players.

| Workload                       | Baseline | Candidate |
| ------------------------------ | -------: | --------: |
| Single block                   |   202 ms |    176 ms |
| Exact read, 4,096 cells        |   607 ms |    452 ms |
| Exact read, 32,768 cells       | 5,037 ms |  3,743 ms |
| Schematic capture, 4,096 cells |   673 ms |    467 ms |
| Inspect text, 4,096 cells      |   795 ms |    655 ms |
| Survey text, 4,096 columns     | 2,073 ms |  2,072 ms |
| Batch, 100 commands            | 1,497 ms |  1,360 ms |

Exact reads improved by about 26% and capture by 31%; surface survey was
unchanged. Mean whole-container CPU per maximum read fell from 1,832 to
1,638 ms in BDS and from 336 to 222 ms in the bridge. These counters include
idle simulation and sampling overhead, not exclusive handler CPU. The new
protocol removes repeated coordinate objects, but does not eliminate native
cell reads or polling.

After the view-only tuning, another reset scene with one warmup and seven
measured high-quality looks produced a 3,876 ms median versus 5,004 ms at
baseline (23% lower). Its range was 3,707–13,587 ms: the long outlier prevents
a claim of consistently improved view latency. Mean whole-container CPU per
call was 1,830 ms for BDS and 137 ms for the bridge. The representative PNG was
visually checked. This separate run is
`/tmp/mc-perf-team-view-final/results.json`; its metadata records parent commit
`abe9854`, with the view source changes subsequently committed as `1b63395`.

Independent-controller runs use five measured rounds per level. For concurrent
4,096-cell reads, tool-response medians and whole-group throughput were:

| Controllers | Baseline median | Candidate median | Baseline calls/s | Candidate calls/s |
| ----------- | --------------: | ---------------: | ---------------: | ----------------: |
| 1           |          676 ms |           487 ms |             1.37 |              1.88 |
| 4           |        1,420 ms |         1,730 ms |             2.38 |              1.97 |
| 8           |        2,876 ms |         2,972 ms |             2.04 |              2.05 |
| 16          |        5,871 ms |         6,193 ms |             2.07 |              2.01 |

This is a responsiveness and bounded-admission tradeoff, not a universal
throughput improvement. Four-controller throughput fell 17%; eight-controller
throughput was effectively unchanged and sixteen-controller throughput fell
3%. In mixed workloads, large-read median latency also rose from 14.25 to
15.67 s with four controllers and from 25.81 to 31.03 s with eight controllers.
All controllers completed, but rotation does not establish equal observed
completion times. Throughput includes exact-result retrieval; reported tool
latency ends at the tool response and times retrieval separately.

During maximum-size reads plus a separate one-block query, cheap-request
latency was:

| Heavy controllers | Baseline cheap median / maximum | Candidate cheap median / maximum |
| ----------------- | ------------------------------: | -------------------------------: |
| 1                 |                    484 / 616 ms |                     564 / 577 ms |
| 4                 |                1,036 / 1,641 ms |                     817 / 939 ms |
| 8                 |                  337 / 1,953 ms |                   565 / 1,031 ms |
| 16                |                3,442 / 3,593 ms |                     731 / 830 ms |

Every cheap request finished before its heavy group completed. With only five
cheap calls per level, the reported p95 is the observed maximum, not a reliable
production tail estimate. The lower maximum at sixteen controllers is a 77%
reduction in this run. All exact reads passed without timeouts; this fixture
uses application controllers sharing one admin principal, not in-world players.

The sixteen-controller read group processed the same 327,680 cells using 160
compact tasks instead of 640 sparse tasks. Recorded task-input JSON fell from
7,923,840 to 27,440 bytes (99.65% less); this excludes results, MCP messages and
HTTP framing. This deterministic protocol reduction does not imply the same
reduction in total network traffic or elapsed time.

The shared baseline and candidate artifacts are
`/tmp/mc-shared-team-baseline/results.json` and
`/tmp/mc-shared-team-shipping/results.json`.

Artifacts are `/tmp/mc-perf-team-baseline/results.json`,
`/tmp/mc-perf-team-baseline-commands/results.json` and
`/tmp/mc-perf-team-shipping/results.json` on the measurement machine. Preserve
these outside the checkout when rerunning; the tables are the checked-in record.

### Native correctness coverage

`tests/bds/region-performance.ts` validates 4,624 exact cells across negative
coordinates, chunk boundaries and three compact slices, including oriented
stairs, logs, slabs and both door halves. Capture and deferred resource
reconstruction agree with native single-block ground truth. A separate distant
sky region starts genuinely partially unloaded: recovery retained 512 known
cells, retried only 7,680 unknown cells, and returned all 8,192 cells as known
air. Telemetry confirms compact reads, sparse recovery and native readiness
probes. The fixture restores its checkpoint and removes its leases.

The first exploratory run stopped at an already-air `fill` during setup; that
command correctly reported zero successes. The corrected fixture seeds stone
before clearing, and explicitly exercises a deferred-result subset. Failed
setup evidence remains in `/tmp/mc-region-team-candidate/results.json`; the
corrected report is `/tmp/mc-region-team-candidate-fixed/results.json` and the
shipping rerun passed both groups in `/tmp/mc-region-team-shipping/results.json`.

The older concurrency fixture initially assumed every result was inline and
stopped at its first read assertion. It now follows the same exact-result
resource helper as the shared fixture; tool latency still excludes retrieval.
That failed fixture run is retained in `/tmp/mc-concurrent-team-shipping`.

Final validation passed 1,216 unit tests, production/test typechecks, lint,
formatting, the bridge build and generated-source synchronization. The pack
was rebuilt and its installed checksum verified. Native reruns passed all ten
concurrency/write groups, all seven scan-v2 groups, and the resource-contract
fixture. During the mixed view check, the cheap query finished in 300 ms while
the high-quality look took 3,729 ms. Exact native block states, partial write
counts, historical snapshots and unchanged neighboring blocks were preserved.
Artifacts are `/tmp/mc-concurrent-team-final`, `/tmp/mc-scan-team-final`, and
`/tmp/mc-resources-team-final.log`. All temporary fixtures restored their
checkpoints and removed their leases.

## First optimization pass

- **Sparse geometry:** the optimizer visits occupied starting positions in the
  same deterministic X/Y/Z order, preserving its existing cuboid expansion.
  It no longer visits every empty combination of the coordinate axes.
- **Pack scheduling:** ordinary tasks share a cooperative 24 ms / 512-checkpoint
  budget per tick. Block scans/finds and view rays check every 16 cells/rays,
  heightmaps every column, and fill-result counting every 256 returned positions.
  Task order and the result protocol are preserved. Native calls and JSON work
  remain indivisible; this is not a hard cap on total tick duration, nor a
  replacement for the separate job scheduler's budget.
- **Read windows:** volume, surface and view acquisition keep at most four
  requests in flight per call. Each window is fully drained before cancellation,
  error propagation, retries or chunk-lease cleanup; known cells survive a
  partial failure and only missing cells are retried. Later windows stop on a
  transport failure. This bounds concurrency while reducing serial round trips.
- **PNG output:** compression uses level 6, preserving decoded pixels while
  spending less time synchronously compressing on the bridge event loop. Since
  2026-12-25 rows use the Up filter instead of Sub, which makes the files of 3D
  views 7–17% and those of maps and faces 20–40% smaller.

The final run used one warmup and five measured calls for each of the same 17
workloads. All 102 calls succeeded with complete volume/surface coverage.

| Workload                               |    Before |       After |
| -------------------------------------- | --------: | ----------: |
| Optimizer only, 256-block 3D diagonal  | 810.37 ms | **0.31 ms** |
| Optimizer only, solid 4,096-block cube |   1.62 ms |     1.84 ms |
| `block_query read`, 32,768 cells       |  12.582 s | **3.979 s** |
| `block_query read`, 4,096 cells        |   1.551 s | **0.497 s** |
| `schematic capture`, 4,096 cells       |   1.543 s | **0.500 s** |
| `scan survey`, 4,096 columns, image    |   3.255 s | **1.500 s** |
| `scan inspect`, 4,096 cells, image     |   1.777 s | **0.703 s** |
| `look`, low                            |   1.952 s |     1.913 s |
| `look`, medium                         |   2.672 s |     2.599 s |
| `look`, high                           |   4.299 s |     4.319 s |
| `block_query find`, 4,096 cells        |   0.247 s |     0.300 s |

Large reads are about 3.2 times faster. High-quality look latency is effectively
unchanged in this small sample. The single-task `find` trades about 53 ms of
latency for yielding during its loop. Dense optimizer inputs pay a small sorting
overhead; the dramatic improvement is specific to sparse geometry.

Average whole-container Bedrock CPU per maximum volume read went from 2,028 ms
to 1,055 ms, and bridge CPU from 360 ms to 195 ms. For image surveys it went from
643 ms to 399 ms in Bedrock and 110 ms to 62 ms in the bridge. High-quality look
used 121 ms → 92 ms of bridge CPU, with similar Bedrock CPU. These figures include
idle work during each measurement window, so they do not establish equivalent
reductions in exclusive handler CPU or steady-state production utilization.
Follow-up idle samples were 66–82 Bedrock CPU ms/wall second and 14–25 bridge CPU
ms/wall second; compare small differences cautiously.

The existing optimizer output also matched across 1,000 deterministic varied
inputs, and regression tests cover exact sparse/dense coverage, duplicate
coordinates, deterministic ordering, bounded concurrency, failed-window
draining, cancellation and work-budget renewal. PNG byte/pixel round trips pass.

Final validation passed **707 unit tests**, both TypeScript checks, lint,
formatting and the bridge build; the behavior pack was rebuilt and deployed.
Real Bedrock checks confirmed a 32,768-block fill's reported count and exact
readback, a 16-block diagonal with a known-air negative control, and a one-block
query completing in 261 ms during a 4.26-second volume read. All seven existing
`tests/bds/scan-v2.ts` groups passed, including preserved block states, fresh
validation after edits, historical snapshots and unchanged neighboring blocks.
The temporary fixtures were restored, and the test stack was torn down.

## Second pass: writes, scheduling and diagnostics

The follow-up adds ordered bulk writes to shapes and schematics, immutable tool
schema caching, native chunk-readiness probes, earlier result delivery and
bounded performance counters.

- **Writes:** batches contain at most 64 operations and normally at most 32,768
  requested blocks. An existing larger single fill travels alone. The pack
  applies operations sequentially under its cooperative budget and returns
  confirmed per-operation counts. Schematics preserve air/support/door ordering
  and block states. Older packs use acknowledged individual writes. Cancellation
  waits for a dispatched batch; a timeout or invalid acknowledgement reports an
  uncertain placement outcome and never automatically replays that batch.
- **Chunk readiness:** after acquiring a temporary ticking area, probe each
  intersecting horizontal chunk and vertical section, including the exact upper
  and lower Y bounds. At most 4,096 probes are allowed. Only explicit readiness
  skips the fixed 800 ms wait; unsupported, unloaded or invalid regions retain
  settling and confirmed-partial-write retries. Lease acquisition and cleanup
  drain outside the cancelled request context.
- **Schema caching:** compiled input schemas are cached by tool instance,
  preserving different role schemas and fresh per-request authorization and
  handlers. Native schemas avoid unused JSON-schema conversion. A six-tool
  microbenchmark reduced median schema preparation from 0.1458 ms to 0.000203 ms
  per simulated request. This excludes HTTP, tool registration and the SDK's
  remaining discovery-schema conversion, and is not an end-to-end speedup.
- **Scheduling:** short reads can pass expensive queued reads within a read-only
  segment. Reads waiting one second gain FIFO priority. Commands, writes and
  agent/job operations remain ordering barriers. Already-running native calls
  are not preempted. Completed results flush before known expensive operations
  or after 100 ms of processing, with one POST in flight and at most one dispatched
  batch buffered. Small scan tasks remain grouped to avoid extra HTTP overhead.
- **Diagnostics:** the internal bridge `/api/status` response includes task
  outcome counts, input bytes, work-unit counts, pending bytes/count, queue time,
  handler wall time and end-to-end task round-trip time. Each operation retains
  at most 256 timing samples, with cumulative count/mean/max and recent
  p50/p95/p99. Queue time means enqueue-to-poll dispatch; handler time includes
  cooperative yields and excludes waiting behind earlier dispatched handlers.
  Work units mean cells/rays/columns for reads and operations for write batches;
  they are not comparable units of CPU cost. Pack telemetry samples wall-clock
  tick intervals and counts intervals above 75 ms. These are not engine MSPT or
  exclusive CPU measurements. No task payloads or player names are retained.

The final targeted benchmark ran one warmup plus five measured calls per
workload, separately from the concurrency fixture. The latter ran three rounds
at each concurrency level and restored its checkpointed volume afterward.

| Workload                         |             After first pass |                After second pass |
| -------------------------------- | ---------------------------: | -------------------------------: |
| 16-block diagonal build          | 4.216 s (one regression run) |    **0.794 s** (median of three) |
| 32,768-block dense cube          | 2.247 s (one regression run) | **1.575 s** (one regression run) |
| `block_query read`, 32,768 cells |                      3.979 s |                      **3.902 s** |
| `block_query read`, 4,096 cells  |                      0.497 s |                          0.499 s |
| `look`, high                     |                      4.319 s |                      **3.719 s** |
| 100 cheap commands via `batch`   |                      1.453 s |                          1.341 s |

The sparse build improvement is about 5.3× in this fixture, from fewer bridge
round trips and the readiness check. Build comparisons have fewer samples than
the read benchmark and are not production throughput estimates. Large-read CPU
remained similar: 1,021 ms of Bedrock and 191 ms of bridge whole-container CPU per
call, versus 1,055 ms and 195 ms after the first pass. The new diagnostics do not
establish an isolated CPU reduction from this pass.

| Concurrent 4,096-cell reads | Calls | Median latency | Recent sample p95 | Calls/second |
| --------------------------- | ----: | -------------: | ----------------: | -----------: |
| 1                           |     3 |         447 ms |            503 ms |         2.22 |
| 4                           |    12 |       1,113 ms |          1,303 ms |         3.17 |
| 8                           |    24 |       1,782 ms |          2,266 ms |         3.49 |

All reads returned complete coverage with zero errors. Raising concurrency from
four to eight mostly increased latency in this fixture. Small block queries
finished in 407–428 ms while large reads took 4.05–4.28 s; a small query completed
in 246 ms during a 3.73 s high-quality view. These verify progress during expensive
requests, not a guaranteed latency bound. The tick telemetry's final recent
window had p95 57 ms and p99 77 ms; the cumulative mean was 50 ms and maximum
106 ms. The final window includes cleanup/idle time, so it is not an isolated
concurrent-workload tick profile.

Validation passed **756 unit tests**, both typechecks, lint, formatting and build.
All **10 concurrency/write groups** passed, including exact dense and sparse
readback, stairs/log/slab states, both door halves, known air and partial native
failures retaining two confirmed placements. A separate newly generated distant
sky fixture placed and read back all 64 blocks exactly. The high-quality PNG was
visually inspected. All seven existing scan-v2 groups also passed, including
state-preserving capture, build validation, historical snapshots and unchanged
neighboring blocks. Final benchmark artifacts are in
`/tmp/mc-tool-performance-swarm-final`, `/tmp/mc-concurrent-performance-final`,
`/tmp/mc-schema-cache-performance` and `/tmp/mc-swarm-sky-results.json` on the test
machine. The pre-tuning runs were not used for the final timing table.
The disposable Bedrock/bridge stack was stopped and removed after validation.

## Baseline findings

The clearest bridge CPU problem is sparse geometry optimization. The largest
measured Bedrock costs are high-quality `look` and large exact volume reads.
Volume reads also pay substantial latency for sequential bridge round trips.
These are different problems and should be optimized separately.

### Baseline measurement conditions

- Real local-test-world Docker stack, Bedrock **1.26.52.3**, build **51798919**.
- macOS ARM64 host, Bun **1.4.2**. Bedrock runs Linux AMD64 under emulation;
  these numbers are a local baseline, not production throughput estimates.
- Standard flat scene, four fixture mobs, no connected players or active agents.
- One warmup plus **five measured calls per workload**, sequential execution.
  All 17 workloads completed successfully. Volume/surface coverage was complete.
- A temporary ticking area preloaded the scan bounds. Coordinate-based `look`
  still takes its own loading path, including the 800 ms settling wait.
- Latency is client-observed wall time. CPU is the delta of each container's
  cgroup `usage_usec`, divided by five calls. It includes background simulation,
  polling, and measurement overhead; it is **not exclusive handler CPU**.
- Before/after idle samples consumed about **88–98 ms of Bedrock CPU per wall
  second**, and **14–15 ms of bridge CPU per wall second**. Small differences
  between workloads can be noise. Long calls accumulate more idle CPU.
- No tick-duration, concurrency, allocation, or production-traffic profile was
  collected. Five samples do not establish reliable tail latency.

### Baseline real-server results

CPU milliseconds mean processor time, not elapsed request time. Latency is the
median; CPU is the average across each measured workload window.

| Workload                                   | Latency (seconds) | Bedrock CPU ms/call | Bridge CPU ms/call |
| ------------------------------------------ | ----------------: | ------------------: | -----------------: |
| `block_query get`, one block               |             0.197 |                  14 |                 22 |
| `entities count`, radius 32                |             0.201 |                  15 |                 19 |
| `biome get`, loaded coordinate             |             0.199 |                  31 |                 11 |
| `block_query find`, 4,096 cells            |             0.247 |                  88 |                 12 |
| `block_query read`, 4,096 cells            |             1.551 |                 248 |                 73 |
| `block_query read`, 32,768 cells           |            12.582 |               2,028 |                360 |
| `schematic capture`, 4,096 cells           |             1.543 |                 237 |                 57 |
| `scan survey`, 1,024 columns, text         |             0.992 |                 192 |                 53 |
| `scan survey`, 1,024 columns, image        |             0.993 |                 160 |                 79 |
| `scan survey`, 4,096 columns, text         |             3.348 |                 604 |                 72 |
| `scan survey`, 4,096 columns, image        |             3.255 |                 643 |                110 |
| `scan inspect`, 4,096 cells, text          |             1.758 |                 271 |                 64 |
| `scan inspect`, 4,096 cells, image         |             1.777 |                 265 |                 88 |
| `look`, low                                |             1.952 |                 356 |                107 |
| `look`, medium                             |             2.672 |                 721 |                 98 |
| `look`, high                               |             4.299 |               1,489 |                121 |
| `batch`, 100 `time query daytime` commands |             1.449 |                 133 |                 45 |

`find` returns matches, while `read` returns exact state-preserving data. Their
different timings do not make them interchangeable. The cheap batch commands
also do not represent the cost of 100 fills or mob spawns.

### Baseline implementation costs

| Tool/path                                                                     | Work performed and limiting behavior                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `look`                                                                        | Low/medium/high cast 5,184 / 14,400 / 32,400 primary rays, split into 2 / 4 / 9 sequential tasks. A ray can continue through transparent blocks up to three times, for at most four native raycasts. Distance and scene geometry affect cost.                                                                                                        |
| `scan inspect`, `scan validate_site`, `block_query read`, `schematic capture` | Share exact volume acquisition: up to 32,768 cells, 512 per task, so up to 64 sequential read tasks before retries. Each read retrieves block identity and permutation states. Validation can expand the requested construction envelope.                                                                                                            |
| `scan survey`                                                                 | Up to 4,096 columns, 256 per task. Each column uses a downward ray, optional topmost-block fallback, and up to 64 liquid-depth reads. Analysis/rendering then runs in the bridge.                                                                                                                                                                    |
| `build_shape`, `schematic place`                                              | Generate/expand coordinates, optimize cuboids synchronously in the bridge, then await individual writes. Sparse geometry can be disproportionately expensive before any blocks are written. Large fills also cost Bedrock simulation work.                                                                                                           |
| Direct block fills                                                            | The pack walks every returned block location to report the actual placed count. This adds linear work after the native fill; bounding-box capacity cannot safely replace the count for partially loaded regions.                                                                                                                                     |
| `batch`, `jobs`                                                               | Pack-resident jobs already use round-robin execution, a 3 ms budget checked between operations, and a 64-operation cap per tick. A single expensive native operation can still exceed that budget.                                                                                                                                                   |
| `biome locate`                                                                | Synchronous native searches, up to an 8,000-block box edge. Widening is sequential, but refinement submits four searches concurrently. The existing tool-wide exclusive lock avoids overlapping locate calls; it does not bound one native search's duration. Not timed on this flat fixture.                                                        |
| `entities`, `agent`, `agent_goal`, `observe`                                  | Entity density and call/action frequency matter. `entities query` truncates the returned list to 64 after the native query unless `closest` constrains it. Spawns leave ongoing simulation work; active managed characters have per-tick behavior. Observation adds sight rays and entity visibility checks. Busy-world/agent load was not measured. |
| Other tools                                                                   | Ordinary player/effect/sound/camera/persistent-data operations are usually small; broad selectors, large scoreboards, and arbitrary `execute_command`/world operations can change that. `sequence` inherits its child tools' work. `minecraft_wiki` uses external HTTP rather than Bedrock work.                                                     |

Source paths: [read batching](../src/scan/reader.ts),
[look batching](../src/tools/core/look.ts),
[pack handlers and poll loop](../behavior-pack/src/main.ts),
[job scheduler](../behavior-pack/src/job-engine.ts),
[biome search](../src/tools/core/biome.ts),
[agent observation](../behavior-pack/src/agent-observation.ts).

The general bridge poll drains up to **20 tasks**. The pack executes that batch
and posts results together, with no explicit elapsed-time budget or tick yield
between ordinary tasks. Count/byte backpressure already exists, but does not
distinguish a one-block read from thousands of raycasts. Concurrent expensive
calls can therefore delay unrelated small operations. This is a code finding;
the sequential benchmark did not measure that interference.

### Baseline isolated bridge CPU findings

These microbenchmarks ran separately on host Bun after the real-server workload
finished. They measure synchronous function wall time, not Docker CPU counters.

#### Sparse geometry

[`optimizeBlocks`](../src/utils/block-optimizer.ts) visits every combination of
the distinct X, Y and Z coordinates, even when almost all combinations are
empty. A diagonal with N distinct coordinates on each axis incurs N³ outer
candidate checks. The work runs on the same event loop that serves MCP and
bridge HTTP.

| Input             | Actual blocks | Coordinate combinations | Median optimizer time |
| ----------------- | ------------: | ----------------------: | --------------------: |
| 3D diagonal       |            64 |                 262,144 |               13.1 ms |
| 3D diagonal       |           128 |               2,097,152 |               92.1 ms |
| 3D diagonal       |           256 |              16,777,216 |          **810.4 ms** |
| Axis-aligned line |           256 |                     256 |               0.15 ms |
| Solid cube        |         4,096 |                   4,096 |               1.62 ms |

The 256-block diagonal uses valid world heights, -60 through 195. This is an
optimizer-only measurement, not a build latency measurement. It demonstrates
that input block-count limits alone do not bound bridge CPU work well.

#### PNG compression

At baseline, [`encodePng`](../src/utils/render/png.ts) used synchronous `deflateSync` at level 9. Recompressing the actual rendered scanlines at level 6 produced identical
decoded bytes with the following cost/size tradeoff:

| Image                | Level 9 time | Level 6 time | Level 9 compressed bytes | Level 6 compressed bytes |
| -------------------- | -----------: | -----------: | -----------------------: | -----------------------: |
| Inspect 4,096 cells  |     15.73 ms |      2.43 ms |                   30,619 |                   31,561 |
| Look high            |     29.03 ms |      3.06 ms |                   31,117 |                   38,012 |
| Survey 4,096 columns |     16.82 ms |      2.02 ms |                   12,736 |                   17,079 |

This isolates compression, not full rendering or tool latency. Level 6 saves
bridge event-loop time but does not reduce Bedrock raycasts or polling waits.

## Follow-up priorities

1. **Measure production tick impact.** Use the new diagnostics with production
   traffic. The local emulated flat world does not establish real-player tail
   latency, engine MSPT or CPU attribution. Scheduling can prioritize queued
   reads but cannot interrupt an already-running handler.
2. **Bound expensive native operations.** Biome searches and native fills cannot
   be preempted by the new checkpoints. Profile before choosing smaller native
   input limits or subdividing these operations.
3. **Profile the remaining workloads.** Normal-terrain biome searches, multiple
   active agents and large entity populations require separate fixtures; the
   concurrency benchmark covers reads, look and dense/sparse writes. Rank total load by cost × observed call
   rate, not just the most expensive individual call.

Existing ways to save work: use `block_query get`/small bounds for exact checks,
choose low-quality `look` when sufficient, and re-render a valid `scan`
snapshot when historical data is acceptable. `validate_site` must keep reading
fresh data. Use `batch`/`jobs` for ordered bulk commands rather than one MCP
round trip per command.

## Reproduce

Run from the repository root using the
[local-test-world skill](../.agents/skills/local-test-world/SKILL.md):

```sh
.agents/skills/local-test-world/scripts/bds.sh up --scene
MC_PERF_OUTPUT=/tmp/mc-tool-performance-after bun tests/bds/tool-performance.ts
MC_PERF_OUTPUT=/tmp/mc-tool-performance-after bun tests/bds/bridge-cpu-performance.ts
bun tests/bds/concurrent-performance.ts
.agents/skills/local-test-world/scripts/bds.sh down
```

The first benchmark requires the local disposable compose stack at port 8060
and cgroup v2 CPU counters. It creates/removes a temporary ticking area; its
measured operations do not modify blocks or entities. The standard scene
setup does modify the disposable test world.

Outputs default to `/tmp/mc-tool-performance`: `results.json` contains every
measured call and CPU window, PNGs preserve representative images, and
`bridge-cpu.json` contains optimizer/compression samples. Set `MC_PERF_OUTPUT`
to preserve separate runs and `MC_PERF_SAMPLES` to change the real-server
sample count. Run the two benchmarks sequentially to avoid CPU contention.
`MC_PERF_FILTER` optionally selects workload labels using a regular expression
for targeted reruns. Historical baseline artifacts are in
`/tmp/mc-tool-performance`, and the final comparison is in
`/tmp/mc-tool-performance-after` on the machine used for this investigation.

Both scripts passed test TypeScript checks, targeted lint and formatting
checks. The real-server run passed all 102 warmup/measured calls, representative
images were inspected, and compression byte round trips passed. The disposable
stack was torn down after measurement.

The concurrency fixture runs 1/4/8 simultaneous exact reads, mixed expensive and
cheap reads, a high-quality view, repeated sparse builds, a dense fill and
stateful/partially failing schematics. It checkpoints and restores its test
volume and saves JSON plus a representative PNG under
`/tmp/mc-concurrent-performance`. Set `MC_CONCURRENT_OUTPUT` and
`MC_CONCURRENT_SAMPLES` to preserve separate runs or change the concurrency
sample count. Run it separately from CPU benchmarks. Status telemetry can be
read inside the disposable bridge container:

```sh
docker compose -f docker-compose.bds-e2e.yml exec -T bridge wget -qO- http://127.0.0.1:8059/api/status
```
