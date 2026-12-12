import { randomUUID } from "node:crypto";
import { agentContext } from "../../agent/context.js";
import { z } from "zod";
import { BaseTool, type SequenceStep } from "../base/tool.js";
import type { ToolCallResult, InputSchema } from "../../types.js";
import { ToolSchemaCache } from "../../utils/tool-schema-cache.js";
import {
  cancelledResult,
  runSequence,
  validateSequenceSteps,
} from "../../utils/sequence-runner.js";

const controls = {
  wait_time: z.number().min(0).max(60).optional(),
  on_error: z.enum(["stop", "continue", "retry"]).optional(),
  retry_count: z.number().int().min(1).max(10).optional(),
};
const stepSchema = z.union([
  z
    .object({
      tool: z.string().min(1),
      arguments: z.record(z.string(), z.unknown()),
      ...controls,
    })
    .strict(),
  z
    .object({
      type: z.literal("wait"),
      tool: z.string().optional(),
      ...controls,
    })
    .strict(),
  z
    .object({ tool: z.string().min(1), type: z.string().min(1), ...controls })
    .passthrough()
    .refine(
      (step) => !("arguments" in step),
      "Use tool and arguments without legacy type/inline parameters"
    ),
]);
const sequenceSchema = z
  .object({
    steps: z.array(stepSchema).min(1).max(100),
    description: z.string().optional(),
  })
  .strict();

export interface GlobalSequenceStep extends SequenceStep {
  tool?: string | undefined;
}

export class SequenceTool extends BaseTool {
  readonly name = "sequence";
  readonly description =
    'Run 1-100 ordered calls as {tool,arguments,...controls}, with paginated results. A 31 MiB sequence detail budget applies. Overflow retains step outcomes and marks omitted details. All inputs are validated before execution. Example: [{tool:"world",arguments:{action:"set_time",time:6000}}]. Wait with {type:"wait",wait_time:2}; wait_time on calls delays afterward. Controls: on_error stop (default), continue (overall result still fails), or retry; retry_count is additional attempts. Cancellation stops all policies. Retry requires explicit replay safety or a failure before dispatch. Unknown or partial outcomes are never retried. Legacy {tool,type,...parameters} is supported. No nested sequences; agent.batch remains available.';
  override readonly nativeInputSchema = sequenceSchema;
  private binding = new AbortController();
  override setWorld(world: Parameters<BaseTool["setWorld"]>[0]): void {
    if (this.world !== world) {
      this.binding.abort();
      this.binding = new AbortController();
    }
    super.setWorld(world);
  }
  private readonly schemas = new ToolSchemaCache();
  private toolRegistry = new Map<string, BaseTool>();
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      steps: {
        type: "array",
        description:
          "1-100 calls: {tool,arguments,...controls}, legacy inline calls, or {type:wait,wait_time}",
      },
      description: { type: "string", description: "Optional sequence label" },
    },
    required: ["steps"],
  };
  setToolRegistry(tools: Map<string, BaseTool>): void {
    this.toolRegistry = tools;
  }

  async execute(args: unknown): Promise<ToolCallResult> {
    const parsedPlan = sequenceSchema.safeParse(args);
    if (!parsedPlan.success)
      return this.createErrorResponse(
        `Invalid sequence: ${parsedPlan.error.message}`
      );
    return this.executeParsed(parsedPlan.data);
  }

  protected override async executeParsed(
    args: z.infer<typeof sequenceSchema>
  ): Promise<ToolCallResult> {
    const steps: GlobalSequenceStep[] = args.steps.map((step) => ({
      ...step,
      type: "type" in step ? step.type : "execute",
    }));
    const invalid = validateSequenceSteps(steps);
    if (invalid) return this.createErrorResponse(invalid);
    const signal = AbortSignal.any(
      [
        this.binding.signal,
        this.world?.connectionSignal,
        agentContext.getStore()?.signal,
      ].filter((s): s is AbortSignal => !!s)
    );
    if (signal?.aborted) return cancelledResult();
    const prepared = new Map<
      SequenceStep,
      { tool: BaseTool; args: Record<string, unknown> }
    >();
    for (const step of steps) {
      if (step.type === "wait" && !("arguments" in step)) continue;
      const tool = step.tool ? this.toolRegistry.get(step.tool) : undefined;
      if (!tool)
        return this.createErrorResponse(
          `Tool '${step.tool}' not found in registry`
        );
      const {
        tool: _tool,
        type,
        wait_time: _wait,
        on_error: _error,
        retry_count: _retry,
        ...params
      } = step;
      const input =
        "arguments" in step
          ? { ...(step["arguments"] as Record<string, unknown>) }
          : { ...params };
      if (!("arguments" in step)) {
        const properties = tool.inputSchema.properties;
        if (properties["op"]) input["op"] = type;
        else if (
          properties["action"] &&
          (type !== "execute" || tool.inputSchema.required?.includes("action"))
        )
          input["action"] = type;
      }
      if (
        tool === this ||
        tool.name === "sequence" ||
        input["action"] === "sequence" ||
        input["category"] === "sequence"
      )
        return this.createErrorResponse("Nested sequences are not supported");
      const schema = this.schemas.get(tool)["~standard"];
      let parsed = await schema.validate(input);
      // Native-only tools may omit legacy InputSchema metadata; let their
      // canonical validator identify the legacy action/op discriminator.
      if (
        parsed.issues &&
        !("arguments" in step) &&
        type !== "execute" &&
        !tool.inputSchema.properties["action"] &&
        !tool.inputSchema.properties["op"]
      ) {
        const action = await schema.validate({ ...input, action: type });
        parsed = action.issues
          ? await schema.validate({ ...input, op: type })
          : action;
      }
      if (parsed.issues)
        return this.createErrorResponse(
          `Invalid ${step.tool} step: ${JSON.stringify(parsed.issues)}`
        );
      const validated = parsed.value;
      if (tool.name === "agent" && validated["action"] !== "status")
        validated["request_id"] ??= randomUUID();
      prepared.set(step, { tool, args: validated });
    }
    return runSequence(
      steps,
      async (step) => {
        const call = prepared.get(step);
        if (!call) return this.createErrorResponse("Invalid sequence step");
        const context = agentContext.getStore();
        return context
          ? agentContext.run({ ...context, sequence: true }, () =>
              BaseTool.runValidated(call.tool, call.args)
            )
          : BaseTool.runValidated(call.tool, call.args);
      },
      (seconds) => this.delay(seconds, signal),
      signal
    );
  }
}
