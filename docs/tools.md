# Tool reference

[Project overview](../README.md) · [Documentation index](README.md)

The full `/mcp` endpoint registers 23 tools; `/mcp/agent` registers `agent`, `agent_goal`, `observe`, and gameplay-only `jobs`. [Player Mode](player-mode.md) on `/mcp/player` has 21 first-person tools for one character. There is no legacy alias mode.

### Core Tools

- `agent` - Named simulated players: create, list, join, rename, appearance, status, inventory inspection, navigation, movement, turn, jump, equip, mine, place, interact, use, attack, stop, respawn and gameplay batch; admin-only leave/remove and spawn overrides
- [`embodied_agent`](embodied-agents.md) - Create and supervise first-person Jev players from the administrator endpoint. Runs can spend model credits.
- `agent_goal` - Bounded follow, farm, retreat, protect and hunt goals, with ownership, progress and cancellation
- `player` - Player management (location, items, abilities)
- `blocks` - Typed block placement and fills, with explicit permutation states and placement modes
- `world` - Time, weather, online players, connection information and chat
- `camera` - In-game viewpoints and fades for explicitly selected players (`player_name`, `players`, or `all_players:true`)
- `system` - Scoreboard and UI display
- `minecraft_wiki` - Wiki search
- `sequence` - Multi-tool chaining execution
- `scan` - Three focused actions: `survey` maps terrain and proposes unvalidated sites; `inspect` renders an exact volume or historical snapshot; `validate_site` freshly checks clearance, support, and neighbor exclusions. Candidate IDs label heuristic surface groups, not verified buildings. See [terrain inspection](#terrain-inspection).
- `look` - First-person view: what a player standing somewhere would see (from a player's eyes or any point; sees through glass, marks visible mobs)
- `effects` - Apply/query/remove status effects on a player
- `entities` - Query/filter/remove/tag entities; `op:"spawn"` arranges mobs in a ring, grid or scatter pattern
- `block_query` - `get` reads one block, `get_many` checks scattered positions, `find` locates a block type, and `read` returns an exact bounded volume with full permutation states and explicit coverage.
- `biome` - Locate the nearest biome by name (from the world seed, so unexplored chunks work), read the biome at a point, or list biome ids. Read-only; it never moves players
- `sounds` - Play a sound to a player or at a world location
- `persistent_data` - Read/write key-value data that persists in the world save

### Construction and commands

- `build_shape` - Cube, line, sphere, cylinder, ellipsoid, torus, helix, Bezier curve, paraboloid and hyperboloid. Use `action:"describe"` with a `shape` to retrieve its parameter schema, then pass those parameters in `params` to build. Existing geometry, optimization and chunk-loading behavior is retained.
- `schematic` - Place multi-material structures from regions or compressed voxels, including block states. `action:"capture"` exports a bounded volume; pass its `data.result` back with a new `origin` to copy it.
- `execute_command` - Execute a single raw command, preserving failures and success counts.
- `batch` - Execute multiple raw commands with native scheduling, loading assistance, and failure summaries.
- `jobs` - Stream large ordered operation sets with progress, bounded buffers, cancellation, and reconnectable receipts.

### Checking scattered blocks

Use `block_query` with `op:"get_many"` to check 1–512 integer positions in a
single pack request. The bridge reads each distinct location once and returns
`data.blocks` in input order, including duplicates. Each entry contains
`x`, `y`, `z`, `block`, `states` and `loaded`. The counts in `data.coverage`
include repeated positions.

```json
{
  "op": "get_many",
  "locations": [
    { "x": 3, "y": 64, "z": 8 },
    { "x": 42, "y": 70, "z": -5 }
  ]
}
```

Like `get`, this operation leaves unloaded chunks alone. Incomplete coverage
returns a tool error with the observed blocks and explicit unknown entries
(`loaded:false`, `block:null`). Known air has `loaded:true`. Use `read` for a
contiguous volume that needs automatic chunk loading.

### Schematic plans, transforms and checkpoints

`schematic` placement validates the complete payload before any block write.
Use exactly one ordinary representation: ordered `regions`, or
`palette` + `size` + `voxels`, with optional `paletteStates`. Later regions win
overlaps before material grouping. Coordinates and RLE values must be integers;
RLE counts must sum exactly to the three-dimensional size, every palette index
must exist, and `paletteStates`, when supplied, must match the palette length.
The total expanded region work or voxel volume is limited to 2,000,000 cells;
regions are limited to 8,000. Origin-adjusted Y must stay within −64..319.

Capture exports are an explicit exception to the one-representation rule:
pass the complete `data.result` back with a new origin. Its RLE is authoritative;
exported regions, cells and statistics are advisory. This preserves the full
copy even when the advisory regions are truncated. Explicit air regions clear
blocks; voxel air defaults to skip unless `air_mode:"place"` is supplied.

For copies or programmatic reads, set `format:"rle"` on `schematic`
`action:"capture"` or `block_query` `op:"read"`. This keeps the complete
voxel runs, palette, states, origin, size, air mode and statistics. It skips
the advisory `regions` and `cells` arrays and sets both truncation flags to
`true`. Coverage still reports unknown cells. Omit `format` or use
`format:"full"` for the usual grouped coordinates and regions, subject to
their size limits. Large results in either format can require resource reads.

```json
{
  "action": "capture",
  "bounds": {
    "min": { "x": 0, "y": 64, "z": 0 },
    "max": { "x": 15, "y": 79, "z": 15 }
  },
  "format": "rle"
}
```

Use `action:"plan"` with the same placement payload to obtain bounds, expanded
work, overlap count, unique final cells, fill operations, materials and a textual
top preview. The preview shows the highest planned cell in each column, with a
32×32 maximum and a bounded legend. Planning does not write blocks, reserve space
or validate that the world still matches a previous observation.

```json
{
  "action": "plan",
  "origin": { "x": 100, "y": 64, "z": 100 },
  "regions": [
    { "x": 0, "y": 0, "z": 0, "x2": 4, "z2": 4, "block": "stone" },
    { "x": 2, "y": 0, "z": 2, "block": "gold_block" }
  ]
}
```

`transform` accepts `mirror:"x"` or `"z"` and
`rotation:0|90|180|270`. It mirrors the indicated coordinate axis first, then
rotates clockwise viewed from above, keeping the input footprint minimum as
the destination anchor. Voxel transforms use the complete declared footprint,
including skipped cells. Runtime block defaults are resolved before transforming
partial/omitted state maps. Supported orientation families include cardinal and
facing directions, log/pillar axes, stairs (including mirrored inner/outer
corners), and two-high door directions/hinges.
When the runtime exposes numeric/cardinal door aliases, either explicitly
supplied alias updates its default counterpart before transformation;
contradictory explicitly supplied pairs are rejected before writes.
Unknown state semantics and custom blocks are rejected before writes; for
example, rail direction transforms are currently unsupported. Transformed or
checkpoint-tracked placements support at most 256 input block permutations.

```json
{
  "action": "place",
  "origin": { "x": 100, "y": 64, "z": 100 },
  "transform": { "mirror": "x", "rotation": 90 },
  "regions": [
    { "x": 0, "y": 0, "z": 0, "block": "oak_stairs" },
    {
      "x": 1,
      "y": 0,
      "z": 0,
      "block": "oak_log",
      "states": { "pillar_axis": "x" }
    }
  ]
}
```

`action:"checkpoint"` captures complete block permutations within inclusive
bounds, at most 32,768 cells, returning a `checkpoint_id`. Handles belong to the
authenticated role/principal and expire after `ttl_seconds` (default 300,
range 30–900). The bridge retains at most eight handles and 262,144 cells across
original/expected snapshots; each checkpoint reserves twice its captured cell
count. Capacity exhaustion rejects the new checkpoint. Disconnect/rebind clears
handles; `discard_checkpoint` releases one explicitly. Checkpoints are ephemeral
and cover block permutations only: inventories, block NBT and entities are not
captured or restored.

Pass `checkpoint_id` on a placement inside those bounds to track its expected
post-edit state. Readback must match the intended full permutations, including
unchanged cells; a partial, unacknowledged or mismatching write leaves the
baseline uncertain. Untracked edits are treated as conflicts.

`restore` requires an explicit `conflict_policy`. `abort` reads the current
volume and refuses every write if any permutation differs from the tracked
baseline, or if that baseline is uncertain. `overwrite` permits restoration
despite conflicts. Both policies compare the entire volume with the original
checkpoint and write only changed cells plus any linked halves of doors or
beds affected by the edits or their supports. Counts reflect these writes.
If the volume already matches, the fresh read verifies it and the tool reports
zero writes. After any successful placement, the tool verifies the entire
checkpoint again, including untouched cells.
The read/check/write cycle is **not atomic** against player actions or other
builders, and native block updates can affect neighboring cells.

```json
{"action":"checkpoint","bounds":{"min":{"x":100,"y":64,"z":100},"max":{"x":104,"y":66,"z":104}},"ttl_seconds":300}
{"action":"place","checkpoint_id":"<returned UUID>","regions":[{"x":100,"y":64,"z":100,"block":"gold_block"}]}
{"action":"restore","checkpoint_id":"<returned UUID>","conflict_policy":"abort"}
{"action":"discard_checkpoint","checkpoint_id":"<returned UUID>"}
```

### Terrain inspection

Use one survey to identify the reference and choose a candidate lot, then validate
that lot immediately before building. Inspect only when an extent or obstruction
is unresolved. All bounds are inclusive integers; the current API supports
`minecraft:overworld` only.

```json
{"tool":"scan","arguments":{"action":"survey","bounds":{"min":{"x":-16,"z":-16},"max":{"x":24,"z":24}},"footprint":{"width":9,"depth":9,"height":7}}}
{"tool":"scan","arguments":{"action":"inspect","snapshot_id":"<survey snapshot_id>","candidate_id":"candidate-1","render":{"views":["iso","top"]}}}
{"tool":"scan","arguments":{"action":"validate_site","bounds":{"min":{"x":12,"y":64,"z":0},"max":{"x":20,"y":70,"z":8}},"exclude":[{"min":{"x":0,"y":64,"z":0},"max":{"x":8,"y":72,"z":8}}],"setback":3}}
```

The coordinates above are examples: use the observed ground height and the
neighbor's confirmed bounds. Survey can also use `target:{x,z}` or
`target:{player_name}` with `radius` (default 16). There is no implicit player
fallback. Supply `reference`, `side`, and `setback` to constrain survey proposals.
Candidate IDs label connected surface groups; paths, touching roofs and natural
building materials can make grouping ambiguous. Candidates are not guaranteed
whole-building bounds. Proposed sites remain unvalidated.

`validate_site` checks every cell in the build envelope, an optional `clearance`
margin around its sides and top, and full-block support immediately beneath its
footprint. The floor belongs inside the envelope and must currently be air.
Exclusions use horizontal spacing: `setback:3` requires three empty columns
between inclusive rectangles (including diagonal separation). Results are
`clear`, `blocked`, or `unknown`; incomplete required-cell coverage never
establishes clearance. `readCoverage` separately describes the enclosing read
box, including unused cells beneath the surrounding clearance margin.
Conservative support recognition can reject unfamiliar blocks. A clear result
is an observation, not a reservation or a guarantee against subsequent edits.

`inspect` accepts exact 3D `bounds`, or a `snapshot_id` for another view without
another world read. Set `render.views` (up to four), `render.cut_y`, and
`render.format` (`image`, `text`, or `plans`). Survey supports `image` or `text`
and terrain views. Snapshots are historical, scoped to their caller, limited to
16 entries / 131,072 cells, and expire after 30 seconds. Candidate inspection
reads a fresh volume covering the candidate and a one-column margin. It starts
16 blocks below the candidate or one below the lowest surveyed ground within
that box, whichever is lower, clipped to the world floor. Use explicit bounds
for deeper foundations or a structure that extends beyond the survey.
Site validation always reads fresh. Responses
include capture intervals and coverage. Unread voxels are magenta in images
and `!` in text plans.

Surveys read at most 4,096 columns; volume reads and site checks read at most
32,768 cells, at full resolution. Loaded areas need no temporary ticking area
or loading delay; incomplete reads retry only missing samples. Use
`block_query op:"read"` for exact cells/states and `schematic action:"capture"`
for copying. Large exact exports may omit `cells` or `regions`, with truncation
flags; the compressed voxel representation remains complete, using `skip` for
unknown or filtered cells and explicit air for known empty cells.

### Migrating callers

The old scan actions and flat coordinate arguments have been removed:

| Previous call                | Replacement                                        |
| ---------------------------- | -------------------------------------------------- |
| `scan heightmap`             | `scan survey` with 2D bounds                       |
| `scan structure`             | `scan inspect` with 3D bounds and `render` options |
| `scan probe` / `scan column` | `block_query read` with 3D bounds                  |
| `scan probe` for copying     | `schematic capture` with 3D bounds                 |

Legacy `coarse`, `analysis`, `ascii`, `detail`, and `image` arguments are rejected.
Use `render.format` and bounded full-resolution sections. Schematic placement
still accepts the existing payload without an `action`, or `action:"place"`.

The separate `build_*` tools, `spawn`, `send_message`, and `world` action `run_command` have been removed. Update callers as follows:

```json
{"tool":"build_shape","arguments":{"shape":"sphere","params":{"centerX":0,"centerY":70,"centerZ":0,"radius":4,"material":"stone"}}}
{"tool":"entities","arguments":{"op":"spawn","entityType":"cow","count":3,"x":0,"y":64,"z":0,"pattern":"ring","radius":4}}
{"tool":"world","arguments":{"action":"send_message","message":"Hello!"}}
{"tool":"execute_command","arguments":{"command":"time set day"}}
```

For targeted chat, use `player` action `send_message` or `world` action
`send_message` with `target`. New sequences should use `{tool,arguments}`;
legacy `{tool,type,...parameters}` calls remain supported. See the input and
result contracts below before migrating automation.

### Owned entity groups

Use `entities` with `op:"spawn", owned:true` to create entities through the native
API and receive `group_id` plus exact `entity_ids`. Ownership comes from the
authenticated administrator credentials; the handle is generated by the server.
Ordinary spawning remains compatible and does not create an owned group unless
requested. An optional unsigned 32-bit `seed` makes scatter positions repeatable.
Owned entities use native initial persistence, preventing ordinary distance-based
despawning; death and explicit removal still end their lifetime.

```json
{"op":"spawn","entityType":"minecraft:cow","count":3,"x":0,"y":64,"z":0,"pattern":"scatter","radius":4,"seed":42,"owned":true}
{"op":"group_query","group_id":"<handle from spawn>"}
{"op":"group_remove","group_id":"<handle from spawn>"}
```

Group operations require the same credentials that spawned the group. Cleanup
uses registered entity IDs, so nearby entities of the same type and entities with
copied group tags are unaffected. Partial spawn and lost-acknowledgement errors
retain the group handle. Inspect that handle or the operation receipt instead of
repeating the spawn. Group removal is safe to retry and reports `complete:false`
when IDs are unavailable or removal fails.

The registry survives bridge reconnects, but not a world/pack restart. It holds
only in-memory ownership records: persistent native entities can outlive those
records across a restart. Clean up owned groups before restarting when their
handles are needed for later exact cleanup. The registry holds
at most 128 groups with up to 200 entities each. Live groups are never evicted.
Confirmed deaths release their IDs; a missing entity could be unloaded, so its ID
is conservatively retained. Empty group receipts expire after ten minutes.
Generic despawn/unload events do not relinquish ownership. An old pack rejects
owned operations explicitly until rebuilt and redeployed.

### Input and execution contracts

Use `tools/list` as the input reference. Every tool publishes its canonical
execution schema, including action-specific required fields and selector
alternatives. Unknown or
mixed-action fields are rejected. `sequence` validates every child against that
tool's registered schema before executing the first step; this validates input,
not whether the world will still satisfy the operation when it runs.

`build_shape` requires `params` for builds, with the exact fields and limits for
the selected shape. Missing or invalid shape parameters fail sequence preflight
before any child runs. `action:"describe"` returns that same parameter schema
without building.

Agent actions and goals require exactly one character selector where applicable;
batch/job steps have typed physical-action bodies and cannot inject another
character or request ID. Gameplay discovery omits privileged lifecycle actions,
spawn overrides and command jobs. Goal starts expose their model, behavior and
limit constraints; detailed policy help is available at
`minecraft://help/agent-goal` on both endpoints.

`persistent_data` accepts strings, finite numbers, booleans and JSON values.
Player scope requires `player`; world scope rejects it. `get`, `set` and `delete`
require `key`; only `set` accepts `value`. Objects/arrays are serialized to JSON,
and values above 32 KiB are rejected before a sequence starts.

Block edits take a plain `block_id` and a separate typed `states` map. Inline
state syntax in `block_id` is rejected. `set_block` supports `replace`, `keep`
and `destroy`; `fill_area` additionally supports `hollow` and `outline`.
`keep` preserves non-air blocks, `destroy` drops replaced blocks, `hollow` clears
the interior, and `outline` preserves it. Coordinates are integers, Y is
−64..319, and fills cover at most 32,768 inclusive cells in either corner order.
For example:

```json
{
  "action": "set_block",
  "x": 0,
  "y": 64,
  "z": 0,
  "block_id": "oak_log",
  "states": { "pillar_axis": "x" },
  "mode": "keep"
}
```

Camera calls require exactly one of `player_name`, `players` or
`all_players:true`. The last option snapshots the currently online players;
there is no implicit broadcast. A new operation supersedes earlier timers only
for its selected players. Animated calls and camera sequences clear their view
by default; `auto_clear:false` retains it. `reset` clears the view; restoring
movement or camera-input permissions requires the corresponding `set_mode`.

```json
{
  "action": "smooth_move",
  "player_name": "ExactPlayerName",
  "x": 0,
  "y": 70,
  "z": 0,
  "look_at_x": 0,
  "look_at_y": 64,
  "look_at_z": 4,
  "duration": 2
}
```

Cross-tool sequences accept 1–100 calls and standalone waits:

```json
{
  "steps": [
    {
      "tool": "blocks",
      "arguments": {
        "action": "set_block",
        "x": 0,
        "y": 64,
        "z": 0,
        "block_id": "stone"
      }
    },
    { "type": "wait", "wait_time": 0.5 },
    {
      "tool": "block_query",
      "arguments": { "op": "get", "x": 0, "y": 64, "z": 0 }
    }
  ]
}
```

In legacy calls, `type` supplies the tool's `action`/`op`; tools without one use
`type:"execute"`. Keep `wait_time`, `on_error` and `retry_count` outside
`arguments`. Waits are 0–60 seconds; retry counts are 1–10 additional attempts.
Failures stop by default. `on_error:"continue"` keeps going but the overall result
still fails. Cancellation stops subsequent calls, waits and retries, and preserves
completed results. Nested cross-tool and tool-local sequences are rejected;
`agent.batch` remains available.

Sequence output is accumulated one step at a time. Each run retains up to
31 MiB of serialized step records and base64 images, with a separate reserve
for compact receipts. The summary includes up to 4,096 characters of step
messages. Read the result resource for the ordered records and images.
If a step exceeds the remaining budget or the 1,000-image cap, its receipt
keeps its status, attempt count and a short message, sets `detailsOmitted`,
and reports `omittedImages`. The sequence reports `omittedSteps` and
`omittedImages` totals. Image offsets refer to retained images. Execution
continues under the requested error policy, even when output is omitted.

Active sequences share 128 MiB across the bridge and 64 MiB per authenticated
role and principal, including tool-local sequences. Each reserves 1 MiB for
receipts before execution. If that reservation fails, `SEQUENCE_CAPACITY`
reports a retryable `not_started` with no steps dispatched. Details and images
are charged as steps finish. Under shared pressure, an admitted sequence
keeps compact receipts with `omissionReason: "sequence_capacity"`. Charges
are released after response formatting, including on cancellation or error.
The limits cover retained serialized output. A child can temporarily allocate
more while running. Completed resources have their own retention limits below.

**Never replay an unknown mutation outcome.** `outcome:"unknown"` or
`retryable:false` prevents sequence retries even when `on_error:"retry"` is set.
Automatic retries require explicit `retryable:true` or a confirmed
`outcome:"not_started"` with no veto. Partial results, unclassified failures and
thrown exceptions without that guarantee stop retries. Inspect status or read
the world to reconcile what happened. Cancellation cannot
undo an already executed mutation. An absent retry flag does not establish that
repeating a mutation is safe; preserve documented agent/job retry identifiers.

An uncertain native operation now includes a `minecraft://operations/{id}`
receipt URI in its error message. Read it with `resources/read` using the same
authenticated principal. A `completed` receipt means a native response arrived;
inspect `result.statusCode` and its data to determine success. `pending`,
`unknown`, and unavailable/expired receipts do not prove that a mutation failed.
Receipts are retained in bridge memory for at most five minutes, bounded to
512 entries / 16 MiB across callers. Capacity pressure evicts reads first
and unresolved mutations last. Successful reads delivered on time may have
only a completed receipt with `detailUnavailable` to avoid retaining the
observation twice. Oversized result details can be unavailable,
and bridge restarts clear receipts. The pack keeps a generation-scoped bounded
outbox and retries result delivery across transient disconnects without
re-executing the associated operations. This is reconciliation, not durable undo
or a guarantee of delivery across process/world restarts.

### Results and resources

Tool execution returns one JSON envelope as both `structuredContent` and the
first text content block. Parse the text as JSON when structured output is
unavailable. The common fields are `success`, optional `message`, `data`, `error`,
`code`, `outcome`, `retryable`, and `delivery`; MCP `isError` reflects `success`.
Images are separate content blocks. SDK input errors occur before tool execution
and may use the SDK's validation-error format.

The inline JSON threshold is 32 KiB per envelope; the same JSON is carried in both
text and structured output, so this is not a 32 KiB limit on the whole response.
At most four images totaling 2 MiB of base64 text are included inline. Larger
results return `delivery` metadata and, when retained, a resource link. Read its
index, concatenate the JSON page `chunk` strings by following `next`, then parse
the assembled JSON. Images have separate indexed URIs.

Retention is best effort: at most 16 results and 32 MiB across the bridge, for up
to five minutes. The shared FIFO can evict an older result earlier, including
when another principal produces large results. Result resources enforce the
original authenticated role and principal; a controller ID is not an access
boundary. Oversized results that cannot be retained report `delivery` as
unavailable. Fetch promptly and never rerun a mutation to retrieve its details.

| Resource                                      | Access                | Use                                                                                                 |
| --------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------- |
| `minecraft://help/agent-goal`                 | Both roles            | Goal policies and constraints                                                                       |
| `minecraft://results/{id}/{part}`             | Owning role/principal | Exact JSON pages and images from a returned result link                                             |
| `minecraft://blocks/{block}`                  | Admin                 | Runtime block defaults and valid state values                                                       |
| `minecraft://block-catalog/{prefix}/{offset}` | Admin                 | Search block IDs by substring, 64 per page; `_` means all IDs, start at `0` and follow `nextOffset` |
| `minecraft://diagnostics/tools`               | Admin                 | Per-operation calls, failures, response bytes and recent latency                                    |

Diagnostics retain no arguments, identities or result payloads. Counts cover
handlers that ran; SDK input rejections are excluded. For implementation details,
see [tool and resource architecture](architecture.md).

Unsupported player ping, Xbox ID, UUID and device ID are reported as `null`, as are unmeasured world latency and player capacity. `uniqueId` remains the scripting entity ID.

## Usage Examples

### Basic Usage

Just talk naturally to the AI assistant:

```
Tell me my current coordinates
→ Gets player position

Place a diamond block in front of me
→ Places block

Build a glass dome with radius 10
→ Sphere building (hollow)

Create a spiral staircase with stone bricks
→ Helix building

How many villagers are nearby?
→ Entity search
```

### Complex Building

```
I want to build a castle
→ AI automatically combines multiple tools to build

Create a smooth bridge using bezier curves
→ Natural curved bridge with bezier tool

Make it night and start raining
→ World control (time & weather)
```

### Automatic Error Correction

```
User: "Place a daimond_block"
System: ❌ Unknown block: minecraft:daimond_block
        💡 Use the minecraft_wiki tool to search for valid block IDs

AI: Let me search the wiki for the correct ID...
    → Automatically searches for and corrects to "diamond_block"
```
