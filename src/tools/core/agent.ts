import { BaseTool, SequenceStep } from "../base/tool.js";
import { ToolCallResult, ToolCallData, InputSchema } from "../../types.js";
import { AgentDirection } from "../../types/minecraft.js";

/**
 * Coerce an arbitrary agent-SDK return value into a JSON-safe ToolCallData.
 * The socket-be agent methods return plain serializable objects/primitives;
 * the round-trip drops anything non-JSON and yields a sound ToolCallData.
 */
function toToolCallData(value: unknown): ToolCallData {
  if (value === undefined) {
    return null;
  }
  return JSON.parse(JSON.stringify(value)) as ToolCallData;
}

/**
 * High-level agent control tool
 * AI-friendly design that makes complex agent operations easy to execute
 */
export class AgentTool extends BaseTool {
  readonly name = "agent";
  readonly description =
    "Agent automation: move/turn/teleport agent, mine/place blocks, inventory management, item collection/dropping, block inspection. Perfect for automated building, resource gathering, exploration. Actions: move(forward/back/left/right), teleport(coordinates), mine_block(direction), place_block(slot+direction), get_inventory, collect_item, attack";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Agent action to perform",
        enum: [
          "move",
          "turn",
          "teleport",
          "attack",
          "mine_block",
          "place_block",
          "inspect_block",
          "detect_block",
          "get_position",
          "collect_item",
          "drop_item",
          "drop_all",
          "get_inventory",
          "set_item_in_slot",
          "sequence",
        ],
      },
      direction: {
        type: "string",
        description: "Direction for movement/rotation/block operations",
        enum: ["forward", "back", "left", "right", "up", "down"],
      },
      distance: {
        type: "number",
        description: "Number of blocks to move (1-10)",
        minimum: 1,
        maximum: 10,
        default: 1,
      },
      x: { type: "number", description: "X coordinate for teleportation" },
      y: { type: "number", description: "Y coordinate for teleportation" },
      z: { type: "number", description: "Z coordinate for teleportation" },
      slot: {
        type: "number",
        description: "Inventory slot (1-16)",
        minimum: 1,
        maximum: 16,
      },
      item_id: {
        type: "string",
        description: "Item ID (e.g., minecraft:stone, minecraft:dirt)",
      },
      amount: {
        type: "number",
        description: "Item amount (1-64)",
        minimum: 1,
        maximum: 64,
        default: 1,
      },
      data: {
        type: "number",
        description: "Item data/aux value",
        default: 0,
      },
      steps: {
        type: "array",
        description:
          'Array of agent actions for sequence. Each step should have "type" field and relevant parameters.',
      },
    },
    required: ["action"],
  };

  /**
   * Executes an agent action
   *
   * @param args - Agent operation parameters
   * @param args.action - The action to execute (move, turn, teleport, attack, etc.)
   * @param args.direction - The movement/rotation direction (north, south, east, west, up, down)
   * @param args.distance - The movement distance (default: 1)
   * @param args.x - X coordinate (used for teleport)
   * @param args.y - Y coordinate (used for teleport)
   * @param args.z - Z coordinate (used for teleport)
   * @param args.slot - The inventory slot number (0-35)
   * @param args.item_id - The item ID (standard Minecraft format)
   * @returns The tool execution result
   */
  async execute(args: {
    action: string;
    direction?: string;
    distance?: number;
    x?: number;
    y?: number;
    z?: number;
    slot?: number;
    item_id?: string;
    amount?: number;
    data?: number;
    steps?: SequenceStep[];
  }): Promise<ToolCallResult> {
    if (!this.agent) {
      return {
        success: false,
        message:
          "Agent not available. Ensure Minecraft is connected and agent is spawned.",
      };
    }

    try {
      const { action } = args;
      let result: unknown;
      let message: string;

      switch (action) {
        case "move": {
          if (!args.direction)
            return { success: false, message: "Direction required for move" };
          const distance = args.distance || 1;
          for (let i = 0; i < distance; i++) {
            await this.agent.move(args.direction as AgentDirection);
          }
          message =
            distance === 1
              ? `Agent moved ${args.direction}`
              : `Agent moved ${distance} blocks ${args.direction}`;
          break;
        }

        case "turn":
          if (!args.direction || !["left", "right"].includes(args.direction)) {
            return {
              success: false,
              message: 'Direction must be "left" or "right" for turn',
            };
          }
          await this.agent.turn(
            args.direction as AgentDirection.Left | AgentDirection.Right
          );
          message = `Agent turned ${args.direction}`;
          break;

        case "teleport":
          if (
            args.x !== undefined &&
            args.y !== undefined &&
            args.z !== undefined
          ) {
            await this.agent.teleport({ x: args.x, y: args.y, z: args.z });
            message = `Agent teleported to (${args.x}, ${args.y}, ${args.z})`;
            result = { x: args.x, y: args.y, z: args.z };
          } else {
            await this.agent.teleport();
            message = "Agent teleported to player location";
          }
          break;

        case "attack":
          if (!args.direction)
            return { success: false, message: "Direction required for attack" };
          await this.agent.attack(args.direction as AgentDirection);
          message = `Agent attacked ${args.direction}`;
          break;

        case "mine_block":
          if (!args.direction)
            return {
              success: false,
              message: "Direction required for mine_block",
            };
          await this.agent.destroyBlock(args.direction as AgentDirection);
          message = `Agent mined block ${args.direction}`;
          break;

        case "place_block":
          if (!args.direction || !args.slot)
            return {
              success: false,
              message: "Direction and slot required for place_block",
            };
          await this.agent.placeBlock(
            args.direction as AgentDirection,
            args.slot
          );
          message = `Agent placed block from slot ${args.slot} ${args.direction}`;
          break;

        case "inspect_block":
          if (!args.direction)
            return {
              success: false,
              message: "Direction required for inspect_block",
            };
          result = await this.agent.inspect(args.direction as AgentDirection);
          message = `Agent inspected block ${args.direction}`;
          break;

        case "detect_block":
          if (!args.direction)
            return {
              success: false,
              message: "Direction required for detect_block",
            };
          result = await this.agent.detect(args.direction as AgentDirection);
          message = `Agent detected block ${args.direction}`;
          break;

        case "get_position":
          result = await this.agent.getLocation();
          message = "Agent position retrieved";
          break;

        case "collect_item":
          if (!args.item_id)
            return {
              success: false,
              message: "item_id required for collect_item",
            };
          await this.agent.collect(args.item_id);
          message = `Agent collected ${args.item_id}`;
          break;

        case "drop_item": {
          if (!args.direction || !args.slot)
            return {
              success: false,
              message: "Direction and slot required for drop_item",
            };
          const dropAmount = args.amount || 1;
          await this.agent.dropItem(
            args.direction as AgentDirection,
            args.slot,
            dropAmount
          );
          message = `Agent dropped ${dropAmount} items from slot ${args.slot} ${args.direction}`;
          break;
        }

        case "drop_all":
          if (!args.direction)
            return {
              success: false,
              message: "Direction required for drop_all",
            };
          await this.agent.dropAllItems(args.direction as AgentDirection);
          message = `Agent dropped all items ${args.direction}`;
          break;

        case "get_inventory": {
          if (!args.slot)
            return {
              success: false,
              message: "Slot required for get_inventory",
            };
          const itemDetail = await this.agent.getItemDetail(args.slot);
          const itemCount = await this.agent.getItemCount(args.slot);
          const itemSpace = await this.agent.getItemSpace(args.slot);
          result = { detail: itemDetail, count: itemCount, space: itemSpace };
          message = `Inventory info for slot ${args.slot} retrieved`;
          break;
        }

        case "set_item_in_slot": {
          if (!args.slot || !args.item_id)
            return {
              success: false,
              message: "Slot and item_id required for set_item_in_slot",
            };
          const setAmount = args.amount || 1;
          const setData = args.data || 0;
          await this.agent.setItem(args.slot, args.item_id, setAmount, setData);
          message = `Set ${setAmount} ${args.item_id} in slot ${args.slot}`;
          break;
        }

        case "sequence":
          if (!args.steps) {
            return this.createErrorResponse(
              "steps array is required for sequence action"
            );
          }
          return await this.executeSequence(args.steps as SequenceStep[]);

        default:
          return { success: false, message: `Unknown action: ${action}` };
      }

      return {
        success: true,
        message: message,
        data: {
          action,
          result: toToolCallData(result),
          timestamp: Date.now(),
        },
      };
    } catch (error) {
      return {
        success: false,
        message: `Agent operation error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Agent-specific sequence step execution
   *
   * @param step - The step to execute
   * @param index - The index of the step
   * @returns The step execution result
   *
   * @protected
   * @override
   */
  protected override async executeSequenceStep(
    step: SequenceStep,
    index: number
  ): Promise<ToolCallResult> {
    // The "wait" step is handled by the base class
    if (step.type === "wait") {
      return await super.executeSequenceStep(step, index);
    }

    // Execute the agent-specific step
    const agentArgs = { action: step.type, ...step };
    return await this.execute(agentArgs);
  }
}
