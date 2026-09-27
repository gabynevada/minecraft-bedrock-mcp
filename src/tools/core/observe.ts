import { z } from "zod";
import { BaseTool } from "../base/tool.js";
import { LookTool } from "./look.js";
import type { AgentService } from "../../agent/service.js";
import type { InputSchema, ToolCallResult } from "../../types.js";
const schema = z
  .object({
    agent: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,32}$/)
      .optional(),
    agent_id: z.string().min(1).max(80).optional(),
    image: z.boolean().default(true),
    quality: z.enum(["low", "medium", "high"]).default("low"),
  })
  .strict()
  .refine(
    (a) =>
      Number(a.agent !== undefined) + Number(a.agent_id !== undefined) === 1,
    "Exactly one of agent or agent_id is required"
  );

/** Uses the shared renderer, with no free camera or hidden-entity output. */
export class ObserveTool extends BaseTool {
  readonly name = "observe";
  readonly description =
    "See through your named character's eyes and current facing. Returns visible blocks, crosshair and visible entity IDs, with an optional image (default true). Turn your character to change the view. Currently supports the Overworld. No remote camera or hidden entities.";
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      agent: { type: "string", description: "Your character's name" },
      agent_id: {
        type: "string",
        description: "Your character's immutable ID",
      },
      image: { type: "boolean", description: "Include image (default true)" },
      quality: {
        type: "string",
        description: "Image quality (default low)",
        enum: ["low", "medium", "high"],
      },
    },
  };
  constructor(private readonly agents: AgentService) {
    super();
  }
  async execute(args: Record<string, unknown>): Promise<ToolCallResult> {
    const parsed = schema.safeParse(args);
    if (!parsed.success)
      return { success: false, message: parsed.error.message };
    const { image, ...selector } = parsed.data;
    const target = {
      ...(selector.agent ? { agent: selector.agent } : {}),
      ...(selector.agent_id ? { agent_id: selector.agent_id } : {}),
    };
    const view = new LookTool(true, () => this.agents.visibleEntities(target));
    view.setSocketBEInstances(this.world);
    view.setSelfResolver((s) => this.agents.selfState(s));
    const result = await view.execute({
      ...(selector.agent ? { agent: selector.agent } : {}),
      ...(selector.agent_id ? { agent_id: selector.agent_id } : {}),
      quality: selector.quality,
    });
    if (!image) {
      delete result.images;
      // Image instructions describe the optional attachment, not the observation.
      if (result.message)
        result.message = result.message.split("\nImage (attached below):")[0]!;
    }
    return result;
  }
}
