import { BaseTool } from "../base/tool.js";
import type { InputSchema, ToolCallResult } from "../../types.js";
import type { AgentInput } from "../../agent/protocol.js";
import { agentSchema } from "../../agent/schema.js";
import type { AgentService } from "../../agent/service.js";
/** The service resolves ownership through immutable async session context. */
export class AgentTool extends BaseTool {
  readonly name = "agent";
  readonly description =
    "Control your assigned Bedrock simulated player. join/status/leave/respawn manage lifecycle; join accepts name and rename changes the visible name tag without replacing the player; navigate/move/turn/jump/stop control movement; equip/mine/place/interact/use/attack perform gameplay. Position is a destination for navigate/turn, integer block coordinates for mine/interact, and the SUPPORT block for place (plus face). equip selects an existing slot (0-35), with hotbar_slot required for slots above 8. move uses forward/strafe -1..1 and duration_ms (50..5000). turn takes exactly one of position, entity_id, or yaw with optional pitch. Actions are bounded; running is not completed. Reuse request_id for retries; status with action_id reads retained results. wait_ms defaults to 1000; timeout_ms defaults to 10000 (max 30000). Use look target:self for images and player target:self for inventory. Requires server agent configuration.";
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Operation",
        enum: [
          "join",
          "rename",
          "status",
          "leave",
          "navigate",
          "move",
          "turn",
          "jump",
          "equip",
          "mine",
          "place",
          "interact",
          "use",
          "attack",
          "stop",
          "respawn",
        ],
      },
      request_id: {
        type: "string",
        description:
          "Stable unique mutation ID; reuse only for an identical retry",
      },
      name: {
        type: "string",
        description:
          "Optional spawn name for join; required visible name tag for rename (1-32 letters, digits, _ or -). Join on an existing player updates its name tag. player_name remains the command target; display_name is the visible name.",
      },
      action_id: {
        type: "string",
        description: "Retained action to inspect (status only)",
      },
      position: {
        type: "object",
        description: "Target point or block",
        properties: {
          x: { type: "number", description: "X" },
          y: { type: "number", description: "Y" },
          z: { type: "number", description: "Z" },
        },
        required: ["x", "y", "z"],
      },
      entity_id: { type: "string", description: "Optional entity target" },
      yaw: { type: "number", description: "Minecraft yaw (-180..180)" },
      pitch: { type: "number", description: "Pitch (-89..89)" },
      speed: { type: "number", description: "Movement speed (0.1..1)" },
      tolerance: {
        type: "number",
        description: "Arrival distance (0.1..1, default 0.5)",
      },
      timeout_ms: {
        type: "number",
        description: "Navigation/mining deadline (100..30000 ms)",
      },
      duration_ms: {
        type: "number",
        description: "move/use duration (50..5000 ms)",
      },
      wait_ms: { type: "number", description: "Wait for result (0..31000 ms)" },
      forward: { type: "number", description: "Forward input (-1..1)" },
      strafe: { type: "number", description: "Right input (-1..1)" },
      slot: { type: "number", description: "Inventory slot" },
      hotbar_slot: {
        type: "number",
        description: "Destination hotbar slot (0..8)",
      },
      face: {
        type: "string",
        description: "Support block face",
        enum: ["Up", "Down", "North", "South", "East", "West"],
      },
    },
    required: ["action"],
  };
  constructor(private readonly service: AgentService) {
    super();
  }
  async execute(args: Record<string, unknown>): Promise<ToolCallResult> {
    const parsed = agentSchema.safeParse(args);
    if (!parsed.success)
      return { success: false, message: parsed.error.message };
    return this.service.execute(parsed.data as AgentInput);
  }
}
