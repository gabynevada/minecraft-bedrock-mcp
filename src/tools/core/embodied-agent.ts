import { z } from "zod";
import { agentContext } from "../../agent/context.js";
import { agentNameSchema } from "../../agent/schema.js";
import {
  embodiedPlanOptions,
  resolvePlan,
} from "../../controller/embodied/skills.js";
import type { InputSchema, ToolCallResult } from "../../types.js";
import { BaseTool } from "../base/tool.js";

const agent_id = z
  .string()
  .regex(/^agent_[a-z0-9]+_[a-z0-9]+$/)
  .max(80);
const request_id = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,80}$/)
  .optional();
const schema = z
  .discriminatedUnion("action", [
    embodiedPlanOptions.safeExtend({
      action: z.literal("create"),
      name: agentNameSchema,
      request_id,
    }),
    embodiedPlanOptions.safeExtend({
      action: z.literal("start"),
      agent_id,
      request_id,
    }),
    embodiedPlanOptions.safeExtend({
      action: z.literal("objective"),
      agent_id,
      request_id,
      objective: embodiedPlanOptions.shape.objective.unwrap(),
    }),
    embodiedPlanOptions.safeExtend({
      action: z.literal("intent"),
      agent_id,
      request_id,
      intent: embodiedPlanOptions.shape.intent.unwrap(),
      objective: z.never().optional(),
    }),
    z.strictObject({ action: z.literal("list") }),
    z.strictObject({
      action: z.enum([
        "status",
        "observe",
        "pause",
        "resume",
        "stop",
        "remove",
      ]),
      agent_id,
    }),
  ])
  .transform((input) => {
    if (input.action === "create") {
      const { action, name, request_id, ...plan } = input;
      return {
        action,
        name,
        ...(request_id && { request_id }),
        plan: resolvePlan(plan),
      };
    }
    if (
      input.action === "start" ||
      input.action === "objective" ||
      input.action === "intent"
    ) {
      const { action, agent_id, request_id, ...plan } = input;
      return {
        action,
        agent_id,
        ...(request_id && { request_id }),
        plan: resolvePlan(plan),
      };
    }
    return input;
  });

export type EmbodiedInput = z.output<typeof schema>;
export interface EmbodiedSupervisor {
  execute(input: EmbodiedInput): Promise<ToolCallResult>;
}

export class EmbodiedAgentTool extends BaseTool {
  readonly name = "embodied_agent";
  readonly description =
    "Admin only. Run bounded autonomous survival players through first-person controls. Jev requests may incur charges. create takes name and launches a player. start attaches to an available character by agent_id. Pass intent for adaptive play (e.g. follow a group, find a named player, gather, craft or build). Use mode role with an intent for ongoing play until stopped or limited. Default task mode can finish early. Optional players lists exact names. permissions controls mining, building, chat and mob self-defense. For adaptive play, permissions.doors enables opening doors and gates. permissions.interact also enables controls, containers and passive entities. Optional vision: auto sends occasional first-person schematic images to Jev. Both interaction and images default off. An explicit objective selects a fixed plan. Actions intent and objective replace the plan and reset limits and permissions. Pass plan fields directly, use request_id for retries and check status for completion. Defaults are survive, 60s, 64 task actions (roles budget three actions per second of duration) and 64 model calls. Mining, building and cooperation require opt-in. Shelter requires allow_building. list shows supervised players. Use agent_id for status, observe (first-person), pause, resume, stop (keep character) and remove (delete character).";
  readonly inputSchema: InputSchema = { type: "object", properties: {} };
  override readonly nativeInputSchema = schema;
  constructor(private readonly supervisor: EmbodiedSupervisor) {
    super();
  }
  async execute(raw: unknown): Promise<ToolCallResult> {
    const result = schema.safeParse(raw);
    if (!result.success)
      return { success: false, message: result.error.message };
    return this.executeParsed(result.data);
  }

  protected override async executeParsed(
    input: EmbodiedInput
  ): Promise<ToolCallResult> {
    const context = agentContext.getStore();
    if (
      !context?.initialized ||
      context.closed ||
      context.sequence ||
      context.access?.role !== "admin" ||
      context.access.playerId
    )
      return { success: false, message: "ADMIN_REQUIRED" };
    return this.supervisor.execute(input);
  }
}
