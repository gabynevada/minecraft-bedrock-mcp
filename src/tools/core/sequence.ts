import { randomUUID } from "node:crypto";
import { agentContext } from "../../agent/context.js";
import { agentSchema } from "../../agent/schema.js";
import { z } from "zod";
import { BaseTool, type SequenceStep } from "../base/tool.js";
import type { ToolCallResult, InputSchema } from "../../types.js";
import { SchemaToZodConverter } from "../../utils/schema-converter.js";
import { runSequence } from "../../utils/sequence-runner.js";

export interface GlobalSequenceStep extends SequenceStep {
  tool: string;
}

export class SequenceTool extends BaseTool {
  readonly name = "sequence";
  readonly description =
    'Run ordered steps across tools, retaining each result and image. Each step has tool, type (action/op), and tool parameters. Example: [{tool:"world",type:"set_time",time:6000},{tool:"block_query",type:"get",x:0,y:64,z:0}]. For tools without action/op, type:"execute". Wait with type:"wait",wait_time:2; other wait_time values delay after the step. on_error:stop (default), continue (overall result still fails), or retry. Retries repeat mutations; use only when safe. No nested sequences.';
  private toolRegistry = new Map<string, BaseTool>();
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      steps: {
        type: "array",
        description: "1-100 ordered steps",
        items: {
          type: "object",
          description: "Tool call plus sequence controls",
          properties: {
            tool: {
              type: "string",
              description: "Registered tool name; ignored for wait",
            },
            type: {
              type: "string",
              description:
                "Tool action/op, execute for tools without one, or wait",
            },
            wait_time: {
              type: "number",
              description: "Seconds to wait (0-60)",
              minimum: 0,
              maximum: 60,
            },
            on_error: {
              type: "string",
              description: "Failure policy",
              enum: ["stop", "continue", "retry"],
            },
            retry_count: {
              type: "number",
              description: "Additional attempts (default 3)",
              minimum: 1,
              maximum: 10,
            },
          },
          required: ["type"],
        },
      },
      description: {
        type: "string",
        description: "Optional label for this sequence",
      },
    },
    required: ["steps"],
  };
  setToolRegistry(tools: Map<string, BaseTool>): void {
    this.toolRegistry = tools;
  }

  async execute(args: {
    steps: GlobalSequenceStep[];
    description?: string;
  }): Promise<ToolCallResult> {
    // Validate every tool call before any mutation to avoid partially executing malformed plans.
    const prepared = new Map<
      SequenceStep,
      { tool: BaseTool; args: Record<string, unknown> }
    >();
    if (Array.isArray(args.steps))
      for (const step of args.steps) {
        if (!step || step.type === "wait") continue;
        const tool = this.toolRegistry.get(step.tool);
        if (!tool)
          return this.createErrorResponse(
            `Tool '${step.tool}' not found in registry`
          );
        if (
          tool === this ||
          step.type === "sequence" ||
          step["action"] === "sequence" ||
          step["category"] === "sequence"
        )
          return this.createErrorResponse("Nested sequences are not supported");
        const {
          tool: _tool,
          type,
          wait_time: _wait,
          on_error: _error,
          retry_count: _retry,
          ...params
        } = step;
        const properties = tool.inputSchema.properties;
        const input = { ...params };
        if (properties["op"]) input["op"] = type;
        else if (
          properties["action"] &&
          (type !== "execute" || tool.inputSchema.required?.includes("action"))
        )
          input["action"] = type;
        const parsed = (
          tool.nativeInputSchema ??
          z
            .object(new SchemaToZodConverter().convert(tool.inputSchema))
            .strict()
        ).safeParse(input);
        if (!parsed.success)
          return this.createErrorResponse(
            `Invalid ${step.tool} step: ${parsed.error.message}`
          );
        if (tool.name === "agent") {
          const agent = agentSchema.safeParse(parsed.data);
          if (!agent.success)
            return this.createErrorResponse(
              `Invalid agent step: ${agent.error.message}`
            );
          if (agent.data.action !== "status")
            parsed.data["request_id"] ??= randomUUID();
        }
        prepared.set(step, { tool, args: parsed.data });
      }
    return runSequence(
      args.steps,
      async (step) => {
        const call = prepared.get(step);
        if (!call) return this.createErrorResponse("Invalid sequence step");
        const context = agentContext.getStore();
        return context
          ? agentContext.run({ ...context, sequence: true }, () =>
              call.tool.execute(call.args)
            )
          : call.tool.execute(call.args);
      },
      (seconds) => this.delay(seconds)
    );
  }
}
