import { BaseTool } from "../../base/tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";
import { executeBuildWithOptimization } from "../../../utils/integration/build-executor.js";
import { calculateLinePositions } from "../../../utils/geometry/index.js";
import { BUILD_LIMITS } from "../../../utils/constants/build-limits.js";

/**
 * Tool for building straight-line structures
 *
 * @description
 * Builds a straight row of blocks connecting two points.
 * Ideal for linear structures such as roads, pillars, bridges, and fences,
 * using the Bresenham line drawing algorithm to produce a continuous line.
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildLineTool();
 *
 * // Build a horizontal stone path
 * await tool.execute({
 *   x1: 0, y1: 64, z1: 0,
 *   x2: 20, y2: 64, z2: 0,
 *   material: "stone"
 * });
 *
 * // Build a diagonal bridge
 * await tool.execute({
 *   x1: 10, y1: 64, z1: 10,
 *   x2: 30, y2: 80, z2: 30,
 *   material: "oak_planks"
 * });
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export class BuildLineTool extends BaseTool {
  readonly name = "build_line";
  readonly description =
    "Build a straight line of blocks between two points. Perfect for paths, roads, fences, bridges, pillars, or structural frameworks. Example: from (0,64,0) to (10,80,10) creates a diagonal line useful for building supports or artistic structures";
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Build action to perform",
        enum: ["build"],
        default: "build",
      },
      x1: {
        type: "number",
        description:
          "Starting X coordinate (east-west position where line begins)",
      },
      y1: {
        type: "number",
        description:
          "Starting Y coordinate (height where line begins, typically 64 for ground level)",
      },
      z1: {
        type: "number",
        description:
          "Starting Z coordinate (north-south position where line begins)",
      },
      x2: {
        type: "number",
        description: "Ending X coordinate (east-west position where line ends)",
      },
      y2: {
        type: "number",
        description:
          "Ending Y coordinate (height where line ends, can be different for slopes/ramps)",
      },
      z2: {
        type: "number",
        description:
          "Ending Z coordinate (north-south position where line ends)",
      },
      material: {
        type: "string",
        description:
          "Block type to build the line with (e.g. stone, cobblestone, wood, concrete)",
        default: "minecraft:stone",
      },
    },
    required: ["x1", "y1", "z1", "x2", "y2", "z2"],
  };

  /**
   * Builds a straight-line structure
   *
   * @param args - Build parameters
   * @param args.x1 - Start point X coordinate (east-west position)
   * @param args.y1 - Start point Y coordinate (height; 64 is typically ground level)
   * @param args.z1 - Start point Z coordinate (north-south position)
   * @param args.x2 - End point X coordinate (east-west position)
   * @param args.y2 - End point Y coordinate (height; can differ for slopes)
   * @param args.z2 - End point Z coordinate (north-south position)
   * @param args.material - Block material to use (default: "minecraft:stone")
   * @returns Build execution result
   *
   * @throws When the Y coordinate is out of range (outside -64 to 320)
   * @throws When the line length exceeds the limit (over 100 blocks)
   * @throws When the block count exceeds the limit (over 100 blocks)
   *
   * @example
   * ```typescript
   * // Build a vertical bridge
   * const result = await tool.execute({
   *   x1: 50, y1: 65, z1: 0,
   *   x2: 50, y2: 75, z2: 20,
   *   material: "cobblestone"
   * });
   *
   * if (result.success) {
   *   console.log(`Line build complete: ${result.data.blocksPlaced} blocks placed`);
   * }
   * ```
   */
  async execute(args: {
    action?: string;
    x1: number;
    y1: number;
    z1: number;
    x2: number;
    y2: number;
    z2: number;
    material?: string;
  }): Promise<ToolCallResult> {
    try {
      const {
        action = "build",
        x1,
        y1,
        z1,
        x2,
        y2,
        z2,
        material = "minecraft:stone",
      } = args;

      // Support the action parameter (currently only 'build')
      if (action !== "build") {
        return this.createErrorResponse(
          `Unknown action: ${action}. Only 'build' is supported.`
        );
      }

      // Convert coordinates to integers
      const start = {
        x: Math.floor(x1),
        y: Math.floor(y1),
        z: Math.floor(z1),
      };
      const end = {
        x: Math.floor(x2),
        y: Math.floor(y2),
        z: Math.floor(z2),
      };

      // Validate Y coordinates
      if (start.y < -64 || start.y > 320 || end.y < -64 || end.y > 320) {
        return {
          success: false,
          message: "Y coordinates must be between -64 and 320",
        };
      }

      // Normalize the block ID
      let blockId = material;
      if (!blockId.includes(":")) {
        blockId = `minecraft:${blockId}`;
      }

      // Calculate the line length
      const distance = Math.sqrt(
        Math.pow(end.x - start.x, 2) +
          Math.pow(end.y - start.y, 2) +
          Math.pow(end.z - start.z, 2)
      );

      if (distance > 100) {
        return {
          success: false,
          message: "Line too long (maximum 100 blocks)",
        };
      }

      // Calculate the line coordinates
      const positions = calculateLinePositions(start, end);

      if (positions.length > BUILD_LIMITS.LINE) {
        return {
          success: false,
          message: `Too many blocks to place (maximum ${BUILD_LIMITS.LINE.toLocaleString()})`,
        };
      }

      // Place blocks using the Socket-BE API
      if (!this.world) {
        return {
          success: false,
          message: "World not available. Ensure Minecraft is connected.",
        };
      }

      try {
        // Execute the optimized build
        const result = await executeBuildWithOptimization(
          this.world,
          positions,
          blockId,
          {
            type: "line",
            from: start,
            to: end,
            material: blockId,
            apiUsed: "Socket-BE",
          }
        );

        if (!result.success) {
          return {
            success: false,
            message: result.message,
          };
        }

        return {
          success: true,
          message: result.message,
          data: result.data,
        };
      } catch (error) {
        return {
          success: false,
          message: `Building error: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    } catch (error) {
      return {
        success: false,
        message: `Error building line: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
