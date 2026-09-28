import { BaseTool } from "../base/tool.js";
import type { InputSchema, ToolCallResult } from "../../types.js";
import { gameplayActions } from "../../agent/protocol.js";
import type { AgentInput } from "../../agent/protocol.js";
import { agentSchema } from "../../agent/schema.js";
import type { AgentService } from "../../agent/service.js";
/** The service resolves ownership through immutable async session context. */
export class AgentTool extends BaseTool {
  readonly name = "agent";
  readonly description: string =
    "Create and control named Bedrock players. create requires name, optional spawn and appearance; actions other than create/list/release require agent (name) or agent_id. release stops and releases all players controlled by this controller without deleting them. list returns players and appearance capabilities. inventory reads your slots and equipment. join resumes, leave suspends with appearance and supported equipment saved, remove deletes. appearance accepts arm_size Slim/Wide and skin_color RGB 0..1. Actions queue per player; different players run concurrently. stop cancels active and queued actions. batch runs up to 64 steps in order and stops on failure. Position is destination for navigate/turn, block for interact/mine, SUPPORT block for place plus face. slot defaults to selected hotbar slot for place. move defaults strafe to zero. request_id makes identical retries safe; queued/running is not completed. Query status with action_id. Use matching agent/agent_id in player and look.";
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Operation",
        enum: [
          "create",
          "list",
          "release",
          "inventory",
          "appearance",
          "remove",
          "batch",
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
      agent: {
        type: "string",
        description: "Current control name; mutually exclusive with agent_id",
      },
      agent_id: { type: "string", description: "Stable player record ID" },
      spawn: {
        type: "object",
        description: "Safe spawn point",
        properties: {
          x: { type: "number", description: "Coordinate or color channel" },
          y: { type: "number", description: "Coordinate or color channel" },
          z: { type: "number", description: "Coordinate or color channel" },
        },
        required: ["x", "y", "z"],
      },
      appearance: {
        type: "object",
        description: "Appearance overrides",
        properties: {
          arm_size: {
            type: "string",
            description: "Arm model",
            enum: ["Slim", "Wide"],
          },
          skin_color: {
            type: "object",
            description: "RGB color 0..1",
            properties: {
              red: {
                type: "number",
                description: "Coordinate or color channel",
              },
              green: {
                type: "number",
                description: "Coordinate or color channel",
              },
              blue: {
                type: "number",
                description: "Coordinate or color channel",
              },
            },
            required: ["red", "green", "blue"],
          },
        },
      },
      steps: {
        type: "array",
        items: { type: "object", description: "Action" },
        description: "Ordered batch actions, without selectors or request IDs",
      },
      request_id: {
        type: "string",
        description:
          "Stable unique mutation ID; reuse only for an identical retry",
      },
      name: {
        type: "string",
        description:
          "Required control name for create/rename (1-32 letters, digits, _ or -).",
      },
      action_id: {
        type: "string",
        description: "Retained action to inspect (status only)",
      },
      guard: {
        type: "object",
        description:
          "Optional action preconditions from observe(image:false): generation, agent_id, tick, max_age_ticks (1..40), optional blocks [{position,block,states}], safe_move (verified dry-ground movement), item {slot,fingerprint}, defense {registration,event_id,attacker_id}. Native checks run immediately before execution; guarded actions reject busy queues.",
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
      item_use: {
        type: "string",
        enum: ["consume", "bow"],
        description:
          "Optional verified item adapter for use: consume supports known healing potions/food; bow requires entity_id, ammunition and duration_ms >= 1200",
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
  constructor(
    private readonly service: AgentService,
    restricted = false
  ) {
    super();
    if (restricted) {
      delete this.inputSchema.properties["spawn"];
      this.inputSchema.properties["action"]!.enum = [...gameplayActions];
      this.description =
        "Control your named Minecraft characters through native survival gameplay. create chooses a name at the server-assigned spawn; list shows only your characters. release stops and releases this controller's characters without deleting them and takes no selector. Use agent or agent_id for other actions. inventory reads your items and equipment. observe provides vision through your character. join reclaims a live character; absent characters need admin recovery. Characters stay in the world after disconnect. No leave/remove or spawn override. Actions queue per character; batch runs up to 64 ordered gameplay steps. place uses a support block position and face. request_id makes retries safe; query status with action_id for queued/running actions.";
    }
  }
  async execute(args: Record<string, unknown>): Promise<ToolCallResult> {
    const parsed = agentSchema.safeParse(args);
    if (!parsed.success)
      return { success: false, message: parsed.error.message };
    return this.service.execute(parsed.data as AgentInput);
  }
}
