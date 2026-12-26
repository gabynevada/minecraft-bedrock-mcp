# Tool and resource architecture

The bridge exposes 23 administrator tools on `/mcp` and four gameplay tools on
`/mcp/agent`: `agent`, `agent_goal`, `observe` and restricted `jobs`. The [Player Mode](player-mode.md) catalog on `/mcp/player` is bound to one character. All three endpoints
control the same world through the behavior pack's HTTP polling interface. See
[MCP transport architecture](mcp-modern-architecture.md) for request metadata,
controller leases and protocol migration.

After registration the pack sends its event token in `X-MCP-Poll`. The bridge
can hold one idle poll for up to 400 ms. When work arrives, it waits up to
4 ms for related tasks before dispatching under the usual budgets. Closing
the request, replacing the poll or registering a new session cancels the
wait. An obsolete token receives a disconnected response. Older packs that
omit the header still receive immediate responses.

Packs with `readDispatch` and generation-scoped result receipts may send
`X-MCP-Next` with the current token on the final result POST in a batch.
The bridge waits up to 12 ms for new work. Only consecutive block queries
at the front of the queue qualify, within 256 KiB and the usual scheduling
limits. Each poll cycle executes at most eight batches. Commands and writes
always arrive through the ordinary poll.

For packs advertising `initialReadDispatch`, a normal poll containing only
block queries also qualifies for recovery within the same byte limit.
Mixed batches stay on the ordinary delivery path. The pack reserves space
for compact outcomes of remaining tasks and drains the outbox at half its
8 MiB limit. If delivery fails between handlers, the untouched suffix gets
explicit `not_started` receipts. Started work without evidence remains unknown.
The pack reports cumulative compacted and expired receipt counters.

The bridge keeps one outstanding offer identified by generation and dispatch
ID. A repeated parent acknowledgement or the next authenticated poll can
recover the offer, excluding cancelled or expired tasks. The pack accepts a
dispatch once and echoes its ID in `X-MCP-Dispatch`. The first matching child
result or an acknowledged poll releases the offer. A lost reply triggers
result delivery from the outbox before polling again. A world change or
bridge disconnect invalidates outstanding work. Recovery is in memory.

## Agent control

The same Bedrock character can use either control model. Release its current
controller before handing it over.

- [Managed Agents](agents.md) accept direct actions and delegated goals through
  `/mcp` or `/mcp/agent`. The bridge runs [goals](agent-goals.md) with
  `agent_goal`. A [standalone controller](controller.md) can also drive the
  character through `/mcp/agent`.
- [Embodied Agents](embodied-agents.md) run `EmbodiedAgentController` in
  `src/controller/embodied/`. The admin-only `embodied_agent` tool creates
  a character under a temporary controller and transfers its lease to a
  dedicated [Player Mode](player-mode.md) context. Hosted controllers call
  the same restricted tools in process. Standalone controllers use a player
  credential on `/mcp/player`. The controller builds choices from first-person
  observations, personal inventory, memory and a local plan. With an intent,
  each Jev decision selects a short-term goal and a permitted step together.
  The controller rechecks the step and any visible targets before dispatch
  and checks results through the same restricted interface. When self-defense is enabled,
  first-person reads continue during routine model calls. An urgent read can
  cancel a pending choice. A single loop retains ownership of action dispatch,
  receipts and memory updates.

Both controllers use `src/controller/runtime.ts` for deadlines and model
budgets. Jev is a decision model available to both. The MCP credential
determines which tools the controller can call.

## Source boundaries

`src/transport/pack-bridge.ts` handles pack transport; `pack-adapters.ts` implements
the world/player interfaces and `pack-errors.ts` classifies transport failures.
On the pack side, `main.ts` dispatches tasks, `block-ops.ts` handles native block
operations, and `task-context.ts` shares budget and dimension access.
`agent-registry.ts` handles agent record serialization and restart recovery. The bridge and pack share
wire types, capability flags and scan bounds. Each hello negotiates features
from scratch. Missing flags and incomplete combinations select legacy paths.
The pack build generates deployable copies of these and the agent and job sources. See [development](development.md).

## Contracts and execution

Every tool owns a required `BaseTool.nativeInputSchema`. The schema cache passes
it to MCP registration through `nativeObjectSchema`, which preserves an object
root, strict alternatives and reusable `$defs`. The same schema validates MCP
calls and sequence preflight. Both pass the parsed value to `BaseTool.runValidated`.
Handlers can implement `executeParsed` to reuse that result, including on retries.
Direct callers use `execute` and still validate raw input. Authorization, world
checks and cancellation run at execution time. Tool-specific variants live beside their handlers;
shared helpers construct strict branches and selectors. Legacy `inputSchema`
metadata supports inline sequence dispatch, but does not supply discovery or
validation. There is no tool-name-based contract lookup or JSON-to-Zod fallback.
Consult `tools/list` for each tool's advertised contract.

`build_shape` publishes a strict branch for every geometry. Building requires
`params` matching that shape; `action:"describe"` returns the same parameter
schema. Missing or invalid later shape inputs fail whole-sequence preflight
before earlier steps mutate the world.

Selector variants are concrete strict objects. Zod intersections involving
unions can produce discovery schemas whose accepted inputs differ from runtime
validation, so the contract tests independently validate emitted JSON Schema
with AJV as well as testing the Zod parser. Numeric relationships, world state,
permissions, inventory and runtime block capabilities still require execution
checks; schema acceptance is not proof that a world operation will succeed.

`agent` and `observe` require exactly one character selector where applicable.
`jobs` separates create, append, progress and cancellation inputs; appended
physical actions cannot select another character or inject lifecycle/request-ID
fields. `agent_goal` separates ordinary and persistent protection limits,
requires farming's block-breaking permission and exposes the Jev-only contract
for protection/hunting. Its short discovery description links to retrievable
policy help. These changes preserve the catalogs instead of adding separate
tools for every action.

`persistent_data` separates world/player scopes and read/write operations.
Values are JSON-safe, including numeric and boolean primitives; object/array
values serialize before storage. The 32 KiB encoded-value check participates in
sequence preflight. Invalid input cannot silently discard a player selector or
an irrelevant operation field.

Typed `blocks` edits carry `block_id`, a `states` map and an explicit placement
mode into the pack. Set operations support replace/keep/destroy; fills also
support hollow/outline. State maps retain string, numeric and boolean types.
The pack resolves permutations and applies the requested mode; a native failure
remains a failure. Embedded block sequences validate their entire input first.

Camera operations reserve explicitly selected players. Calls use one exact
name, a list of exact names, or an intentional snapshot of all online players.
A newer operation invalidates older timers for the targets it supersedes;
cancellation clears only cameras still owned by the cancelled operation.
Clearing a view does not restore input permissions, which have explicit
`set_mode` operations. Camera control changes in-game views; `look`/`observe`
produce agent-facing images.

## Ordered work, cancellation and uncertainty

The cross-tool `sequence` accepts conventional `{tool,arguments}` calls and the
legacy `{tool,type,...parameters}` form. Execution controls belong outside
`arguments`. It validates all 1–100 calls against the registered tool schemas
before executing a child, then retains ordered outcomes and images. Nested
sequences are rejected; the typed native `agent.batch` remains available.

The shared runner honors cancellation during calls, waits and retries. Continue
policies retain failures rather than converting a partial run into success.
Retries never repeat an explicitly unknown, cancelled or non-retryable outcome.
A pack task cancelled before delivery can be classified as not started; losing
an acknowledgement after delivery cannot prove whether a mutation occurred.
Once an outcome is unknown, inspect status or the world before deciding how to
recover. No response limit, timeout or client disconnect authorizes replay.

Long jobs retain their own identity, generation, sequence numbers and native
receipts. Accepted jobs and goals are not synchronous sequence transactions;
acceptance is distinct from completion, and cancelling a caller cannot roll
back accepted world mutations. See [streaming jobs](jobs.md)
for their separate limits and retry protocol.

## Result delivery

Every executed tool has the common `toolResultSchema` output contract. The
formatter emits the same JSON envelope in `structuredContent` and the first
text content block; images follow as separate blocks. `success` is required;
`message`, `data`, `error`, `code`, `outcome`, `retryable` and `delivery` are
optional. `isError` is the inverse of `success`. Input validation errors raised
by the SDK occur before this formatter.

The inline envelope threshold is 32 KiB of UTF-8 JSON. Because it appears twice,
this is not a total wire-response budget. Inline images are limited to four and
2 MiB of base64 text in aggregate. If JSON or images exceed the inline budget,
`delivery` records what was returned and links an exact retained result when
possible. Large inline `data` is replaced by the link, not an undocumented
summary. If the full result cannot fit the retention budget, delivery explicitly
reports that its details are unavailable.

`ToolResults` keeps at most 16 entries and 32 MiB in one bridge-wide FIFO, with a
five-minute maximum TTL. Retention counts encoded JSON and base64 image text.
Other callers can cause earlier eviction, and bridge restart discards the cache;
retention is best effort rather than a durable receipt store. Access is scoped
to the authenticated role and principal, independently of controller IDs.

Read `minecraft://results/{id}/index` from the returned link. The index points
to JSON text pages and indexed image resources. Each page includes a `chunk`
and `next`; concatenate chunks in order before parsing the original envelope.
Pages contain up to 4,096 JavaScript string code units, without splitting a
surrogate pair. Image resources contain the original base64 image. Expired,
evicted and wrong-owner reads return resource-not-found. Never rerun a mutation
to recover a missing result.

## Read-only resources and measurement

Administrators and agent owners can read `minecraft://help/agent-goal` and their own retained result
resources. Administrator-only resource templates are:

- `minecraft://blocks/{block}`: installed runtime block defaults, state names and valid values.
- `minecraft://block-catalog/{prefix}/{offset}`: runtime block IDs filtered by substring, with 64 entries per page; `_` selects all IDs and `nextOffset` advances the page.

`minecraft://diagnostics/tools` is an administrator-only fixed resource. It
tracks tool/action counts, failures, accumulated response bytes and p50/p95
latency over the latest 128 samples per operation, up to 256 operation labels.
Measurements are process-local and cover handlers that ran, excluding SDK input
rejections. Response bytes count the formatted MCP tool result, including both
JSON representations and inline image text. Arguments, identities and payloads
are not retained. These measurements support future tool-surface decisions;
tool count alone does not measure usefulness or catalog cost.

Resource authorization follows endpoint authentication. Gameplay credentials
cannot read runtime administrator catalogs or diagnostics. The pack API remains
a trusted internal interface: regular Compose leaves it unpublished, VMware
binds it to loopback, and standalone deployments must choose a private bind
address or firewall boundary. Tool annotations describe behavior to clients;
they do not enforce permissions.

## Validation profiles

`bun test` covers bridge logic, emitted-schema parity, role boundaries and MCP
transport with test fixtures; it does not substitute for native engine checks.
For actual Bedrock behavior, use the [local-test-world skill](../.agents/skills/local-test-world/SKILL.md)
and the explicit [BDS suite manifest](../tests/bds/suite-manifest.ts).

The runner selects comma-separated `BDS_TEST_PROFILES`, defaulting to `core`.
Core includes basic checks, scene setup, scan, catalog, blocks and resources.
`agents` adds named players, restricted access and camera targeting, requiring
manual agent mode and test credentials on the bridge. `recovery` adds transport
and jobs restart scenarios and requires host Docker access. `goals` has its own
agent/model prerequisites. A profile's selection does not claim any other
profile was run.

`bun run test:bds:full` runs the core profile in a disposable Compose stack.
The basic suite reports optional network-bot skips; `BDS_REQUIRE_BOT=1` makes
failure to join fatal. Simulated characters require `MCP_AGENT_MODE=manual`
separately from the optional network bot. Suite receipts go to
`BDS_SUITE_REPORT`, default `/tmp/mcp-bds-suite-results.json` in the runner's
environment. Inspect both suite receipts and optional-check skips when reporting
coverage. Current implementation validation is recorded separately in the
[implementation plan](tool-contract-implementation.md).

### Volume planning and material defaults

`src/scan/planner.ts` chooses full slices, selected runs or pooled coordinates
from the negotiated capabilities and the coverage grid. Recovery only reads
unobserved positions. Lease ownership and cancellation stay in the reader.
Transformed and checkpointed schematics resolve up to 64 distinct runtime
defaults per task. Older packs use individual registry descriptions. The
512-entry cache belongs to a world connection and publishes a lookup only
after validating the complete response, including block order and state types.

### Snapshot rendering

Image and text renderers consume the x/z/y palette grid directly. Each palette
entry maps to a visual style or text class once per request. Unknown cells
retain a separate marker. Multiple isometric perspectives share visible faces,
terrain boxes and entity geometry within the call. Each view computes its own
projection and draw order. No geometry survives the request.

### Admission and dispatch

`src/transport/work-policy.ts` defines read weights, queue limits and poll
capacity. Admission and dispatch charge one permit per 512 cells, 256 columns,
256 rays or 64 defaults. Sixty-four permits fit all sixteen slices of a
maximum-size scan at once, because every exchange with the pack takes about two
ticks whatever it carries. Four usual view batches use nearly all permits. Controllers rotate within a read segment. Aged reads
take priority and mutations remain ordering barriers. At most 20 tasks share
the normal 640-point poll budget. Large work always makes progress.

For ten seconds after any agent task, and while the game is slow, scans and
surveys count for eight times as much. Two full slices are then under way at a
time, so that an agent's next action does not wait behind a whole scan. This
also applies to reads that already wait for permits.

Two consecutive pack reports with at least 20% of tick intervals above 75 ms
reduce the next poll budget to 40 points, one full slice. Two reports at or below 5% restore
the normal budget. Disconnects or 20 seconds without a valid report reset it.
Only the current pack token can adjust dispatch. Older packs still report
diagnostics. These wall-clock intervals include game simulation and host load.

`/api/status` exposes the current budget, limits and aggregate native workload
under `performance.dispatch`. Jobs retain their own round-robin scheduler,
64 operations and 3 ms per tick. Interactive handlers yield cooperatively at
512 steps or 24 ms. Job completion and cancellation remain independent of
interactive requests.

### Native read shortcuts

Packs with `uniformRegions` can prove a whole box while handling its first
slice. The planner considers 8,192–32,768 cells spanning at most 64 horizontal
chunks. The pack checks chunk and section readiness and asks Bedrock whether
any cell differs from a candidate permutation, with unloaded chunks disallowed.
Air uses a type filter. With `sparseRegions`, the pack can enumerate up to
64 exceptions and return their exact permutations in linear index order.
More differences, unsupported filters or unavailable sections fall back to
normal slice data. A malformed proof leaves coverage
unknown. Once any cells have been observed, recovery cannot replace them with
a whole-box result.

`guardedViews` requires compact reads and native region readiness. For low
quality fixed cameras up to 16 blocks away, each of the two row batches checks
readiness before casting. If either declines, the bridge drains both batches,
clears the frame and palette, and recasts through the existing loading helper.
Wider or more detailed fixed views keep one separate readiness probe. Player
and managed-character views retain their pose and visibility checks.

### Pack registration and recovery

One PackSession owns the current world generation, negotiated features,
connection signal, roster and heartbeat. Revision 2 requires both endpoints
to agree on the shared message limits. Its hello includes a world generation
even when simulated players are disabled. The reply confirms the feature
set, limits and registration token. The pack uses that token on polls and
authenticates subsequent POSTs with it. A replacement invalidates the token.
The bridge checks it again after reading each body. These checks prevent
stale traffic on the internal network and do not replace network isolation.

Roster changes have increasing revisions. About every 100 ticks a snapshot
of up to 256 players repairs missing events, including gaps at the current
revision. Older snapshots cannot roll the roster back. Deploy the bridge
first. Legacy packs can still register without a revision, and a token-only
reply selects the previous protocol on a new pack. Legacy messages without
identity cannot provide the same stale-message protection.

During bridge recovery, the SDK gives job status and result queries up to
12 attempts with capped backoff. Uploads keep their original sequence and
retry budget. Pack HTTP timeouts bound how long a dead connection can hold
up registration. Native commands are never rerun to retrieve results.

### Tool composition and module boundaries

The production tool catalog creates separate administrator and gameplay
instances once per bridge. Each MCP request registers its authenticated
role's catalog. Shared services own character and job state. The admin
factory binds both command executors, player resolution and the sequence
registry. The catalog handles world changes and closes tool-owned resources
once at shutdown.

The SDK and server share the result schema in `src/contracts/tool-result.ts`.
Only the server owns result storage. CI checks the committed pack sources
before generation, then runs the architecture tests with the full Bun suite.
Those tests scan static runtime imports for cycles, platform dependencies in
shared pack code and server dependencies in the client. They also exercise
both production catalogs and the sequence execution path. Type-only imports
and computed module paths are outside the runtime scan.
