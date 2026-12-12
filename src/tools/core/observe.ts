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
    "See through your named character's eyes. Always returns a native snapshot: tick/generation, self, sampled visible blocks with states, crosshair, visible entities with positions/bearings, inventory and short-step affordances. Missing samples are UNKNOWN, not air. image:false uses one fast request. image:true (default) adds an optional image and render capture timing, then refreshes the snapshot; image and snapshot are not atomic. Use the snapshot for action guards. Render failure preserves the snapshot with render.status:unavailable. Overworld only. No remote camera or hidden entities.";
  readonly inputSchema: InputSchema = { type: "object", properties: {} };
  override readonly nativeInputSchema = observeSchema;
  constructor(
    private readonly agents: Pick<
      AgentService,
      "observe" | "selfState" | "visibleEntities"
    >
  ) {
    super();
  }
  async execute(args: Record<string, unknown>): Promise<ToolCallResult> {
    const parsed = this.nativeInputSchema.safeParse(args);
    if (!parsed.success)
      return { success: false, message: parsed.error.message };
    return this.executeParsed(parsed.data);
  }

  protected override async executeParsed(
    args: z.infer<typeof observeSchema>
  ): Promise<ToolCallResult> {
    const { image, ...selector } = args;
    let target = {
      ...(selector.agent ? { agent: selector.agent } : {}),
      ...(selector.agent_id ? { agent_id: selector.agent_id } : {}),
    };
    if (!image) return this.agents.observe(target);
    const view = new LookTool(true, (state) =>
      this.agents.visibleEntities(state)
    );
    view.setWorld(this.world);
    view.setSelfResolver(async (s) => {
      const state = await this.agents.selfState(s);
      // A rename during rendering must not redirect the refresh to a new agent.
      if (state.agent_id) target = { agent_id: state.agent_id };
      return state;
    });
    const startedAt = Date.now();
    const started = performance.now();
    const result = await view.execute({
      ...(selector.agent ? { agent: selector.agent } : {}),
      ...(selector.agent_id ? { agent_id: selector.agent_id } : {}),
      quality: selector.quality,
    });
    const completedAt = Date.now();
    const elapsedMs = Math.round(performance.now() - started);
    // Refresh after rendering: a detailed image can take longer than the
    // native action guard's allowed age. Never present the image as an atomic
    // representation of this newer snapshot.
    const snapshot = await this.agents.observe(target);
    if (!snapshot.success) return snapshot;
    return {
      ...snapshot,
      message: result.success
        ? `${snapshot.message ?? "Native observation"}\nImage captured before this snapshot; use snapshot tick/generation for action guards.\n${result.message ?? ""}`
        : `${snapshot.message ?? "Native observation"}\nOptional image unavailable; native snapshot remains usable.`,
      data: {
        ...(snapshot.data as Record<string, unknown>),
        render: {
          status: result.success ? "available" : "unavailable",
          started_at: startedAt,
          completed_at: completedAt,
          elapsed_ms: elapsedMs,
          atomic: false,
          snapshot_captured_after_render: true,
          ...(result.success ? { view: result.data } : {}),
        },
      },
      ...(result.success && result.images ? { images: result.images } : {}),
    };
  }
}
