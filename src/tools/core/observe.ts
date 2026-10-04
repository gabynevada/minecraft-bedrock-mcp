import { z } from "zod";
import { agentSelectorFields, withAgentSelector } from "../../agent/schema.js";
import { BaseTool } from "../base/tool.js";
import { LookTool } from "./look.js";
import type { AgentService } from "../../agent/service.js";
import type { InputSchema, ToolCallResult } from "../../types.js";
export const observeSchema = withAgentSelector(
  z.strictObject({
    ...agentSelectorFields,
    image: z.boolean().default(true),
    quality: z.enum(["low", "medium", "high"]).default("low"),
  })
);

/** Uses the shared renderer, with no free camera or hidden-entity output. */
export class ObserveTool extends BaseTool {
  readonly name = "observe";
  readonly description =
    "See through your named character's eyes. image:false uses one fast native snapshot: tick/generation, self, sampled visible blocks with states, crosshair, visible entities with positions/bearings, own inventory and conservative short-step affordances. Missing samples are UNKNOWN, not air. image:true (default) renders the detailed first-person image. Overworld only. No remote camera or hidden entities.";
  readonly inputSchema: InputSchema = { type: "object", properties: {} };
  override readonly nativeInputSchema = observeSchema;
  constructor(private readonly agents: AgentService) {
    super();
  }
  async execute(args: Record<string, unknown>): Promise<ToolCallResult> {
    const parsed = this.nativeInputSchema.safeParse(args);
    if (!parsed.success)
      return { success: false, message: parsed.error.message };
    const { image, ...selector } = parsed.data;
    const target = {
      ...(selector.agent ? { agent: selector.agent } : {}),
      ...(selector.agent_id ? { agent_id: selector.agent_id } : {}),
    };
    if (!image) return this.agents.observe(target);
    const view = new LookTool(true, () => this.agents.visibleEntities(target));
    view.setSocketBEInstances(this.world);
    view.setSelfResolver((s) => this.agents.selfState(s));
    const result = await view.execute({
      ...(selector.agent ? { agent: selector.agent } : {}),
      ...(selector.agent_id ? { agent_id: selector.agent_id } : {}),
      quality: selector.quality,
    });
    return result;
  }
}
