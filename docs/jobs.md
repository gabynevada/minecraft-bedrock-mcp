# Streaming large jobs

[Project overview](../README.md) · [Documentation index](README.md)

Use `MinecraftClient.jobs` when a script generates thousands of operations. The
`jobs` tool exposes `capabilities`, `blueprint`, `create`, `append`, `seal`, `status`, `results`,
and `cancel`. Jobs live in the behavior pack independently of MCP requests and
controller connections. Acceptance is distinct from completion.

```ts
import { MinecraftClient } from "./src/client/minecraft-client.js";
import type { JobOperation } from "./src/client/jobs.js";

const client = new MinecraftClient({
  url: process.env.MCP_URL!, // /mcp or /mcp/agent
  token: process.env.MCP_BRIDGE_TOKEN!,
});
await client.connect();
try {
  // Create/join Builder through the agent tool first. The job acquires its
  // idle character exclusively; ordinary actions resume after the job ends.
  const job = await client.jobs.create({ kind: "agent", agent: "Builder" });
  console.log(job.key); // Save job_id + generation for reconnect/resume.
  function* steps(): Generator<JobOperation> {
    for (let i = 0; i < 10000; i++)
      yield {
        type: "agent",
        input: { action: "move", forward: 1, duration_ms: 50 },
      };
  }
  await job.write(steps(), { batchSize: 64, maxBufferedBatches: 4 });
  await job.seal();
  console.log(await job.wait()); // Inspect state, failed, skipped, failures.
} finally {
  await client.close();
}
```

## Let a player build a layout

Use `blueprint` when the AI knows which blocks should end up where. The named
player needs the materials and a walkable route. The pack handles movement,
hotbar selection, placement, bounded retries and readback. The AI can still use
individual `agent` actions for custom interactions when the job releases the player.

```ts
const job = await client.jobs.blueprint(
  { agent: "Pip", wait_ms: 15000 },
  {
    origin: { x: 17, y: -60, z: 17 },
    palette: { A: "cyan_carpet", B: "white_carpet" },
    rows: ["ABAB", "BABA", "ABAB"],
  }
);
console.log(job.key, job.summary);
```

For direct MCP calls, use `jobs` with `action:"capabilities"` to obtain
`generation` and `server_time`. Supply those as `generation` and a fresh
`job_id` of the form `<server_time>_<uuid>` to `action:"blueprint"`, alongside
`agent` or `agent_id`, the layout in `blocks`, and an optional `wait_ms`
(0–15000). If the state is still open or running, use `status` with the same
key. Retrying an identical submission with that key returns the existing job.

- Patterns run in alternating row directions from the northwest corner. Columns
  increase X and rows increase Z. Use one letter or digit per color and `.` to
  skip a cell. The grid is limited to 64 rows and 64 columns.
- For 3D builds, `blocks` can be an ordered array of
  `{position:{x,y,z},block,face?}` cells. Specify the destination and the
  support face (default `Up`). List the supports first. Use simple blocks
  whose inventory and placed IDs match. Verification compares IDs only, so use
  manual controls for orientation, linked parts, or items with a different ID.
- A blueprint accepts 1–512 cells within the upload byte limit. For larger
  builds, append `{type:"build",position,block,face?}` to an agent job.
- Read `summary.build` for placed and matching cells, native placement attempts,
  retries, moves, walking distance in blocks, hotbar swaps and ticks. Default
  behavior stops on a failed cell. Use `on_error:"continue"` for independent
  targets. Failure receipts identify the index, position and material.
- For `MISSING_MATERIAL`, restock the player. For `TARGET_OCCUPIED`, inspect
  the conflict. For `PLACEMENT_UNCONFIRMED`, check the world before resuming.
  After correcting a known failure, resubmit the layout with a fresh key.
  Visible matching blocks are skipped. No materials are granted automatically.

Administrative jobs use `kind:"commands"`. Operations can be
`{type:"command",command:"..."}`, `{type:"set",position:{x,y,z},block:"stone"}`,
or `{type:"fill",from:{x,y,z},to:{x,y,z},block:"stone"}`. Typed block writes accept
`states`; fills are limited to 4,096 blocks per operation. The optional
`coalesceSets()` client generator compresses consecutive identical X-adjacent
sets into fills. Use it only where intermediate block updates do not matter.
Restricted credentials can submit only physical gameplay operations; jobs do not
bypass reach, inventory, movement, mining time, or character ownership.

The client accepts synchronous or asynchronous operation generators, uses one
ordered upload stream, and waits for buffer capacity. It retries identical
uploads after transport failures. Do not invoke multiple writers on one job.
Independent jobs may progress concurrently; character jobs claim one character
for their lifetime. Close/disconnect does **not** cancel a job: use `job.cancel()`.
An unsealed job is cancelled with `UPLOAD_IDLE` after two minutes empty,
starting at creation or when its last buffered operation finishes. Polling
status, reading results and repeating an accepted page no longer extend this
deadline. Seal completed uploads promptly. Buffered and executing operations
are exempt from upload expiry.

When a summary advertises `completion_events: true`, the TypeScript client's
`job.wait()` uses `status` with `wait_ms: 1000` for sealed, running jobs. A
completion notification wakes the request early. The bridge always checks
the pack for the actual state, including when a notification is lost. The
optional wait accepts 0–1,000 ms and defaults to zero. Pass `pollMs` to
`job.wait()` for a specific polling interval. Aborting the wait leaves the
job running.

The pack accepts 100,000 operations per job and 1,024 per append. Each job
buffers up to 4,096 operations and 1 MiB of conservatively estimated data.
The client writer and internal command batches split uploads at 200,000
estimated bytes. The pack schedules up to eight active jobs globally.
A restricted principal can occupy up to four of those slots, shared by all
its controllers. A fifth create returns `JOB_PRINCIPAL_CAPACITY`. Wait for an
existing job to finish or cancel it before submitting more. Administrators
retain access to all eight slots. This limits one restricted principal's
share and does not guarantee reserved capacity for every principal.
A round-robin scheduler executes at most 64 operations or three milliseconds
per tick. The bridge also bounds pending transport work to 512 tasks / 8 MiB,
with a 2 MiB maximum task. One expensive Minecraft command cannot be preempted.
Use small typed fills for predictable workloads. Polling, character lease heartbeats, and other
jobs continue between ticks. Native gameplay advances at its normal tick rate.

When the pack advertises `submit_commands`, the bridge can submit an internal
admin command batch of up to 512 commands and 200,000 estimated bytes in a
single request. The pack validates the whole page before accepting a sealed
job. The job key binds the world generation, caller, error policy and command
hash. If the acknowledgement is lost, the bridge attempts cancellation with
that key. It never submits a replacement batch. Commands may already have run.

For up to 25 commands the bridge reads completion and receipts together.
Larger uploads and older packs retain the create, append and seal sequence.
The single-page command submission is internal.

`results` returns a rolling 128-operation window with an `after` cursor and
`truncated` flag. Summaries retain exact tallies and the first 50 failures. Append
receipts retain 128 sequence/hash pairs; older append numbers are rejected,
never replayed. The pack retains the **64 most recently finished jobs** for
up to ten minutes, including jobs created by batch and build tools. Further
completions evict the oldest finished job. Active jobs have separate capacity.
Save results promptly if you need them later.

Creation IDs combine the `server_time` from `capabilities` with a UUID. The
pack remembers up to 4,096 accepted IDs for 35 seconds to prevent replay
after early eviction. If this buffer fills, new jobs receive `JOB_CAPACITY`
until space becomes available. After that window the timestamp itself
prevents reuse. The TypeScript helper manages ID generation.

Jobs and receipts survive **bridge restarts**, but are not persisted across a
world/script restart. Save both fields of `job.key` and use
`client.jobs.resume(key)` after reconnecting. Continue the same operation plan
from `job.summary.accepted` (counted after any compression); do not upload already accepted operations as new
sequence numbers. A generation mismatch or missing job means the outcome is unknown; inspect the world rather than starting the
mutations again. No exactly-once guarantee is claimed across world crashes.

Native jobs incrementally load bounded regions for typed edits and absolute
`setblock`, `fill`, `clone`, and `summon` commands. A single operation may span at
most 64 chunks. Relative coordinates, nested `execute`, and structure commands
need caller-managed chunk loading. Areas acquired by a job are released when it
ends. Existing `batch` and internal command-building batches use the same native
scheduler while retaining their public limits and loading guards.

Job steps use bounded job receipts instead of consuming the ordinary character
request-ID history. The existing 64-step `agent batch` also shares its parent
receipt rather than consuming one history entry per child step. Ordinary standalone actions retain their existing retry
history bounds; use jobs for sustained streams.

Run `bun tests/bds/jobs.ts` against the local test stack for 1k/10k/50k command
benchmarks, non-idempotent retry and bridge-restart checks, cancellation, remote
block readback, restricted access, and 4,200 physical character steps. Results
are written to `/tmp/jobs-live-results.json`. Run
`bun tests/bds/batch-performance.ts` separately to check 65 consecutive
batches and 512 long commands on the same disposable stack.
