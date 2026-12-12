import { BaseTool } from "../base/tool.js";
import type { ToolCallResult, InputSchema } from "../../types.js";
import { jobSchema, gameplayJobSchema } from "../../jobs/schema.js";
import type { JobService } from "../../jobs/service.js";
export class JobsTool extends BaseTool {
  readonly name = "jobs";
  readonly description: string =
    "Stream up to 100,000 ordered operations into pack-resident jobs. capabilities returns generation and buffer limits. create requires job_id (timestamp_uuid), generation, kind; agent jobs require agent or agent_id. append requires monotonically increasing sequence starting at 0 and operations; identical retries are safe. BACKPRESSURE means retry after progress. seal finishes input. status returns progress and optionally waits up to 1000 ms for completion (wait_ms); results returns the last 128 operation receipts (after cursor); cancel stops remaining work. Job acceptance is not completion. Jobs survive bridge reconnects, not world restarts. Restricted credentials can only submit physical gameplay. Use the TypeScript client jobs helper for large streams.";
  readonly inputSchema: InputSchema = { type: "object", properties: {} };
  override readonly nativeInputSchema;
  constructor(
    private readonly service: Pick<JobService, "execute">,
    restricted = false
  ) {
    super();
    this.nativeInputSchema = restricted ? gameplayJobSchema : jobSchema;
    if (restricted) {
      this.description =
        "Stream up to 100,000 ordered physical gameplay operations for your character. capabilities returns world generation and buffer limits. create requires kind:agent, agent or agent_id, generation and a timestamp_uuid job_id. append uses sequence numbers from 0 with operations. Retry identical uploads safely; wait on BACKPRESSURE. seal completes input; status optionally waits up to 1000 ms for completion (wait_ms). results returns receipts; cancel stops remaining work. Characters remain subject to native movement, reach, inventory and mining rules. Jobs survive bridge reconnects, not world restarts. Use the TypeScript client jobs helper for large streams.";
    }
    this.description +=
      " For physical construction, call capabilities then blueprint with job_id, generation, agent or agent_id and 1-512 ordered blocks [{position:{x,y,z},block,face?}]. Or blocks:{origin,palette:{A:'white_carpet'},rows:['AA','.A']} from NW (+X,+Z; dot skips). Optional wait_ms up to 15000 on blueprint. Position is the destination. Support face defaults to Up. Uses actual inventory, walks, retries and verifies. Poll status for build metrics and failures. Matching block IDs are skipped. After fixing a blocker, resubmit under a new ID. For larger layouts append type:build operations to an agent job.";
  }
  async execute(args: unknown) {
    const parsed = this.nativeInputSchema.safeParse(args);
    if (!parsed.success)
      return { success: false, message: parsed.error.message };
    return this.executeParsed(parsed.data);
  }

  protected override async executeParsed(
    args: Parameters<JobService["execute"]>[0]
  ): Promise<ToolCallResult> {
    return this.service.execute(args);
  }
}
