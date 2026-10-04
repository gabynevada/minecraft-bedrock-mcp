# Streaming large jobs

[Project overview](../README.md) · [Documentation index](README.md)

Use `MinecraftClient.jobs` when a script generates thousands of operations. The
`jobs` tool exposes `capabilities`, `create`, `append`, `seal`, `status`, `results`,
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
An unsealed job with no requests for two minutes is cancelled automatically.

Limits: 100,000 operations/job, 1,024 operations/append, 4,096 buffered operations
and 1 MiB conservative encoded size/job, eight active jobs globally, 64 retained
jobs. A round-robin scheduler executes at most 64 operations or three milliseconds
per tick. The bridge also bounds pending transport work to 512 tasks / 8 MiB,
with a 2 MiB maximum task. One expensive Minecraft command cannot be preempted; use small typed
fills for predictable workloads. Polling, character lease heartbeats, and other
jobs continue between ticks. Native gameplay advances at its normal tick rate.

`results` returns a rolling 128-operation window with an `after` cursor and
`truncated` flag. Summaries retain exact tallies and the first 50 failures. Append
receipts retain 128 sequence/hash pairs; older append numbers are rejected,
never replayed. Terminal jobs remain queryable for ten minutes. Creation IDs
combine the `server_time` from `capabilities` with a UUID, preventing an expired
job ID from being reused. The TypeScript helper manages these details.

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
are written to `/tmp/jobs-live-results.json`.
