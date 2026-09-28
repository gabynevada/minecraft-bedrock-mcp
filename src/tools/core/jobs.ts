import { BaseTool } from "../base/tool.js";
import type { InputSchema } from "../../types.js";
import type { JobService } from "../../jobs/service.js";
export class JobsTool extends BaseTool {
  readonly name = "jobs";
  readonly description: string =
    "Stream up to 100,000 ordered operations into pack-resident jobs. capabilities returns generation and buffer limits. create requires job_id (timestamp_uuid), generation, kind; agent jobs require agent or agent_id. append requires monotonically increasing sequence starting at 0 and operations; identical retries are safe. BACKPRESSURE means retry after progress. seal finishes input. status returns progress; results returns the last 128 operation receipts (after cursor); cancel stops remaining work. Job acceptance is not completion. Jobs survive bridge reconnects, not world restarts. Restricted credentials can only submit physical gameplay. Use the TypeScript client jobs helper for large streams.";
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Job operation",
        enum: [
          "capabilities",
          "create",
          "append",
          "seal",
          "status",
          "results",
          "cancel",
        ],
      },
      job_id: {
        type: "string",
        description: "Client-generated timestamp_uuid; preserve for retries",
      },
      generation: {
        type: "string",
        description:
          "World generation returned by capabilities; never replace when resuming",
      },
      kind: {
        type: "string",
        description: "Execution mode",
        enum: ["commands", "agent"],
      },
      agent: { type: "string", description: "Character name for agent jobs" },
      agent_id: { type: "string", description: "Stable character ID" },
      on_error: {
        type: "string",
        description: "Failure policy, default stop",
        enum: ["stop", "continue"],
      },
      sequence: {
        type: "number",
        description: "Append sequence, starts at zero",
      },
      operations: {
        type: "array",
        description:
          "Up to 1024 operations: {type:command,command}, {type:set,position,block,states?}, {type:fill,from,to,block,states?} (max4096 blocks), or {type:agent,input:{action,...}} without selectors/lifecycle/request IDs",
        items: { type: "object", description: "Operation" },
      },
      after: {
        type: "number",
        description: "Results index cursor, default -1",
      },
    },
    required: ["action"],
  };
  constructor(
    private service: JobService,
    restricted = false
  ) {
    super();
    if (restricted) {
      this.inputSchema.properties["kind"]!.enum = ["agent"];
      this.inputSchema.properties["operations"]!.description =
        "Physical gameplay operations: {type:agent,input:{action,...}}. No selectors, lifecycle actions or request IDs inside input.";
      this.description =
        "Stream up to 100,000 ordered physical gameplay operations for your character. capabilities returns world generation and buffer limits. create requires kind:agent, agent or agent_id, generation and a timestamp_uuid job_id. append uses sequence numbers from 0 with operations. Retry identical uploads safely; wait on BACKPRESSURE. seal completes input; status/results show progress; cancel stops remaining work. Characters remain subject to native movement, reach, inventory and mining rules. Jobs survive bridge reconnects, not world restarts. Use the TypeScript client jobs helper for large streams.";
    }
  }
  execute(args: unknown) {
    return this.service.execute(args);
  }
}
