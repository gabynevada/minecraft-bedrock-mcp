import { BaseTool, SequenceStep } from "../base/tool.js";
import { ToolCallResult, ToolCallData, InputSchema } from "../../types.js";
import {
  SetBlockMode,
  FillBlocksMode,
  type FillBlocksOptions,
} from "../../types/minecraft.js";
import { withLoadedRegion } from "../../utils/integration/ensure-loaded.js";

/**
 * High-level block operation tool
 * Specialized in block placement, area filling, and information retrieval
 */
export class BlocksTool extends BaseTool {
  readonly name = "blocks";
  readonly description =
    "Block operations: single block placement, area filling, terrain analysis. Actions: set_block(single), fill_area(large_regions), get_top_solid_block(surface_level), query_block_data(block_info). Perfect for construction, terraforming, or analyzing terrain. Examples: set_block(x,y,z,stone), fill_area(x1,y1,z1 to x2,y2,z2,dirt), supports replace/keep/destroy modes";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Block operation to perform",
        enum: [
          "set_block",
          "fill_area",
          "get_top_solid_block",
          "query_block_data",
          "query_item_data",
          "query_mob_data",
          "sequence",
        ],
      },
      x: { type: "number", description: "X coordinate" },
      y: { type: "number", description: "Y coordinate" },
      z: { type: "number", description: "Z coordinate" },
      x2: {
        type: "number",
        description: "Second X coordinate for area operations",
      },
      y2: {
        type: "number",
        description: "Second Y coordinate for area operations",
      },
      z2: {
        type: "number",
        description: "Second Z coordinate for area operations",
      },
      block_id: {
        type: "string",
        description:
          "Block ID (e.g., minecraft:stone, minecraft:dirt, minecraft:air)",
      },
      mode: {
        type: "string",
        description: "Block placement/fill mode",
        enum: ["replace", "keep", "destroy", "hollow", "outline"],
      },
      steps: {
        type: "array",
        description:
          'Array of block actions for sequence. Each step should have "type" field and relevant parameters.',
      },
    },
    required: ["action"],
  };

  /**
   * Executes a block operation
   *
   * @param args - Block operation parameters
   * @param args.action - The action to execute (set_block, fill_area, get_top_solid_block, etc.)
   * @param args.x - X coordinate
   * @param args.y - Y coordinate
   * @param args.z - Z coordinate
   * @param args.x2 - End X coordinate (for fill_area)
   * @param args.y2 - End Y coordinate (for fill_area)
   * @param args.z2 - End Z coordinate (for fill_area)
   * @param args.block_id - The block ID (for set_block, fill_area)
   * @param args.mode - The placement mode (replace, hollow, keep, etc.)
   * @returns The tool execution result
   */
  async execute(args: {
    action: string;
    x?: number;
    y?: number;
    z?: number;
    x2?: number;
    y2?: number;
    z2?: number;
    block_id?: string;
    mode?: string;
    steps?: SequenceStep[];
  }): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    try {
      const { action } = args;
      let result: ToolCallData | undefined;
      let message: string;

      switch (action) {
        case "set_block": {
          if (
            args.x === undefined ||
            args.y === undefined ||
            args.z === undefined ||
            !args.block_id
          ) {
            return {
              success: false,
              message:
                "Coordinates (x,y,z) and block_id required for set_block",
            };
          }

          if (!this.validateCoordinates(args.x, args.y, args.z)) {
            return {
              success: false,
              message: "Invalid coordinates. Y must be between -64 and 320.",
            };
          }

          const setOptions =
            args.mode && args.mode !== "replace"
              ? { mode: args.mode as SetBlockMode }
              : undefined;

          {
            const sx = args.x,
              sy = args.y,
              sz = args.z;
            const sBlock = this.normalizeBlockId(args.block_id);
            await withLoadedRegion(
              this.world,
              { minX: sx, minY: sy, minZ: sz, maxX: sx, maxY: sy, maxZ: sz },
              () =>
                this.world!.setBlock(
                  { x: sx, y: sy, z: sz },
                  sBlock,
                  setOptions
                )
            );
          }

          message = `Block ${args.block_id} set at (${args.x}, ${args.y}, ${args.z})`;
          if (args.mode && args.mode !== "replace") {
            message += ` with mode: ${args.mode}`;
          }
          break;
        }

        case "fill_area": {
          if (
            args.x === undefined ||
            args.y === undefined ||
            args.z === undefined ||
            args.x2 === undefined ||
            args.y2 === undefined ||
            args.z2 === undefined ||
            !args.block_id
          ) {
            return {
              success: false,
              message:
                "All coordinates (x,y,z,x2,y2,z2) and block_id required for fill_area",
            };
          }

          if (
            !this.validateCoordinates(args.x, args.y, args.z) ||
            !this.validateCoordinates(args.x2, args.y2, args.z2)
          ) {
            return {
              success: false,
              message:
                "Invalid coordinates. Y values must be between -64 and 320.",
            };
          }

          // Calculate volume for safety check
          const volume =
            Math.abs(args.x2 - args.x + 1) *
            Math.abs(args.y2 - args.y + 1) *
            Math.abs(args.z2 - args.z + 1);

          if (volume > 32768) {
            return {
              success: false,
              message: `Area too large (${volume} blocks). Maximum is 32768 blocks.`,
            };
          }

          let fillOptions: FillBlocksOptions | undefined = undefined;
          if (args.mode && args.mode !== "replace") {
            // Guarded above against "replace", so this is always a
            // non-replace fill mode (Destroy/Hollow/Keep/Outline).
            fillOptions = {
              mode: args.mode as
                | FillBlocksMode.Destroy
                | FillBlocksMode.Hollow
                | FillBlocksMode.Keep
                | FillBlocksMode.Outline,
            };
          }

          {
            const fx = args.x,
              fy = args.y,
              fz = args.z;
            const fx2 = args.x2,
              fy2 = args.y2,
              fz2 = args.z2;
            const fBlock = this.normalizeBlockId(args.block_id);
            result = await withLoadedRegion(
              this.world,
              { minX: fx, minY: fy, minZ: fz, maxX: fx2, maxY: fy2, maxZ: fz2 },
              () =>
                this.world!.fillBlocks(
                  { x: fx, y: fy, z: fz },
                  { x: fx2, y: fy2, z: fz2 },
                  fBlock,
                  fillOptions
                )
            );
          }

          message = `Filled ${result} blocks with ${args.block_id} from (${args.x},${args.y},${args.z}) to (${args.x2},${args.y2},${args.z2})`;
          if (args.mode && args.mode !== "replace") {
            message += ` with mode: ${args.mode}`;
          }
          break;
        }

        case "get_top_solid_block": {
          const location =
            args.x !== undefined && args.z !== undefined
              ? { x: args.x, y: args.y || 320, z: args.z }
              : undefined;

          const topSolid = await this.world.getTopSolidBlock(location);
          // TopSolidBlockResult is a JSON-serializable { blockName, location }.
          result = topSolid as unknown as ToolCallData;

          if (location) {
            message = `Top solid block found at (${args.x}, ${topSolid.location?.y ?? "none"}, ${args.z})`;
          } else {
            message = "Top solid block found at current location";
          }
          break;
        }

        case "query_block_data": {
          // Query results are JSON-serializable arrays of block records.
          result = (await this.world.queryData(
            "block"
          )) as unknown as ToolCallData;
          message = "Block data retrieved";
          break;
        }

        case "query_item_data": {
          result = (await this.world.queryData(
            "item"
          )) as unknown as ToolCallData;
          message = "Item data retrieved";
          break;
        }

        case "query_mob_data": {
          result = (await this.world.queryData(
            "mob"
          )) as unknown as ToolCallData;
          message = "Mob data retrieved";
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
          ...(result !== undefined ? { result, volume: result } : {}),
          timestamp: Date.now(),
        },
      };
    } catch (error) {
      return {
        success: false,
        message: `Block operation error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Block-specific sequence step execution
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

    // Execute the block-specific step. The step carries the action as its
    // `type` plus optional, loosely-typed parameters; narrow each one to the
    // shape `execute` expects.
    const blocksArgs: Parameters<BlocksTool["execute"]>[0] = {
      action: step.type,
      ...(typeof step.x === "number" ? { x: step.x } : {}),
      ...(typeof step.y === "number" ? { y: step.y } : {}),
      ...(typeof step.z === "number" ? { z: step.z } : {}),
      ...(typeof step.x2 === "number" ? { x2: step.x2 } : {}),
      ...(typeof step.y2 === "number" ? { y2: step.y2 } : {}),
      ...(typeof step.z2 === "number" ? { z2: step.z2 } : {}),
      ...(typeof step.block_id === "string" ? { block_id: step.block_id } : {}),
      ...(typeof step.mode === "string" ? { mode: step.mode } : {}),
      ...(Array.isArray(step.steps)
        ? { steps: step.steps as SequenceStep[] }
        : {}),
    };
    return await this.execute(blocksArgs);
  }
}
