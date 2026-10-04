# Tool reference

[Project overview](../README.md) · [Documentation index](README.md)

The full `/mcp` endpoint registers 22 tools; `/mcp/agent` registers `agent`, `agent_goal`, `observe`, and gameplay-only `jobs`. There is no legacy alias mode.

### Core Tools

- `agent` - Named simulated players: create, list, join, rename, appearance, status, inventory inspection, navigation, movement, turn, jump, equip, mine, place, interact, use, attack, stop, respawn and gameplay batch; admin-only leave/remove and spawn overrides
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
- `block_query` - `get` reads one block, `find` locates a block type, and `read` returns an exact bounded volume with full permutation states and explicit coverage.
- `biome` - Locate the nearest biome by name (from the world seed, so unexplored chunks work), read the biome at a point, or list biome ids. Read-only; it never moves players
- `sounds` - Play a sound to a player or at a world location
- `persistent_data` - Read/write key-value data that persists in the world save

### Construction and commands

- `build_shape` - Cube, line, sphere, cylinder, ellipsoid, torus, helix, Bezier curve, paraboloid and hyperboloid. Use `action:"describe"` with a `shape` to retrieve its parameter schema, then pass those parameters in `params` to build. Existing geometry, optimization and chunk-loading behavior is retained.
- `schematic` - Place multi-material structures from regions or compressed voxels, including block states. `action:"capture"` exports a bounded volume; pass its `data.result` back with a new `origin` to copy it.
- `execute_command` - Execute a single raw command, preserving failures and success counts.
- `batch` - Execute multiple raw commands with native scheduling, loading assistance, and failure summaries.
- `jobs` - Stream large ordered operation sets with progress, bounded buffers, cancellation, and reconnectable receipts.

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
reads a fresh inferred volume; site validation always reads fresh. Responses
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

**Never replay an unknown mutation outcome.** `outcome:"unknown"` or
`retryable:false` prevents sequence retries even when `on_error:"retry"` is set.
Inspect status or read the world to reconcile what happened. Cancellation cannot
undo an already executed mutation. An absent retry flag does not establish that
repeating a mutation is safe; preserve documented agent/job retry identifiers.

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
