import { BuildingTool } from "./building-tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";
import { calculateParaboloidPositions } from "../../../utils/geometry/index.js";
import { BUILD_LIMITS } from "../../../utils/constants/build-limits.js";

/**
 * Tool for building paraboloid (satellite-dish-shaped) structures
 *
 * @description
 * Builds a paraboloid from the given center point, radius, and height.
 * Ideal for distinctively shaped structures such as satellite antennas, bowls,
 * and dish-shaped builds, using the mathematical paraboloid equation to produce
 * accurate curves.
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildParaboloidTool();
 *
 * // Build a solid satellite-antenna-shaped structure
 * await tool.execute({
 *   centerX: 0, centerY: 64, centerZ: 0,
 *   radius: 10, height: 12,
 *   material: "iron_block",
 *   hollow: false
 * });
 *
 * // Build a hollow bowl-shaped structure
 * await tool.execute({
 *   centerX: 50, centerY: 70, centerZ: 50,
 *   radius: 8, height: 6,
 *   material: "quartz_block",
 *   hollow: true
 * });
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export class BuildParaboloidTool extends BuildingTool {
  readonly name = "build_paraboloid";
  readonly description =
    "Build PARABOLOID: satellite dish, bowl, dish, parabolic. Requires: centerX,centerY,centerZ,radius,height. Optional: axis,direction";
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Build action to perform",
        enum: ["build"],
        default: "build",
      },
      centerX: {
        type: "number",
        description:
          "Center X coordinate (east-west position of paraboloid base center)",
      },
      centerY: {
        type: "number",
        description:
          "Center Y coordinate (height/vertical position of paraboloid base, typically 64-100)",
      },
      centerZ: {
        type: "number",
        description:
          "Center Z coordinate (north-south position of paraboloid base center)",
      },
      radius: {
        type: "number",
        description:
          "Maximum radius at the top of the paraboloid in blocks. Small: 3-5, Medium: 8-12, Large: 15-20",
        minimum: 2,
        maximum: 50,
      },
      height: {
        type: "number",
        description:
          "Height of the paraboloid in blocks. Small: 5-8, Medium: 10-15, Large: 20-30",
        minimum: 1,
        maximum: 50,
      },
      material: {
        type: "string",
        description:
          "Block type to build with (e.g. stone, glass, wool, concrete, etc.)",
        default: "minecraft:stone",
      },
      hollow: {
        type: "boolean",
        description:
          "Make it hollow (true) for dish shell, or solid (false) for full paraboloid",
        default: false,
      },
      axis: {
        type: "string",
        description:
          "Paraboloid axis direction: x (east-west), y (up-down), z (north-south)",
        enum: ["x", "y", "z"],
        default: "y",
      },
      direction: {
        type: "string",
        description:
          "Opening direction: positive (opens toward +axis), negative (opens toward -axis)",
        enum: ["positive", "negative"],
        default: "positive",
      },
    },
    required: ["centerX", "centerY", "centerZ", "radius", "height"],
  };

  /**
   * Builds a paraboloid (satellite-dish-shaped) structure
   *
   * @param args - Build parameters
   * @param args.centerX - Center X coordinate (east-west base center position)
   * @param args.centerY - Center Y coordinate (base height, typically 64-100)
   * @param args.centerZ - Center Z coordinate (north-south base center position)
   * @param args.radius - Maximum radius (radius at the top of the paraboloid, range 2-50)
   * @param args.height - Height of the paraboloid (in blocks, range 1-50)
   * @param args.material - Block material to use (default: "minecraft:stone")
   * @param args.hollow - Whether to make it hollow (default: false)
   * @returns Build execution result
   *
   * @throws When the Y coordinate is out of range (outside -64 to 320)
   * @throws When the radius is out of range (outside 2-50)
   * @throws When the height is out of range (outside 1-50)
   * @throws When the block count exceeds the limit (over 5000 blocks)
   *
   * @example
   * ```typescript
   * // Build a small decorative bowl
   * const result = await tool.execute({
   *   centerX: 0, centerY: 65, centerZ: 0,
   *   radius: 6, height: 4,
   *   material: "smooth_quartz",
   *   hollow: true
   * });
   *
   * if (result.success) {
   *   console.log(`Paraboloid build complete: ${result.data.blocksPlaced} blocks placed`);
   * }
   * ```
   */
  async execute(args: {
    action?: string;
    centerX: number;
    centerY: number;
    centerZ: number;
    radius: number;
    height: number;
    material?: string;
    hollow?: boolean;
    axis?: "x" | "y" | "z";
    direction?: "positive" | "negative";
  }): Promise<ToolCallResult> {
    try {
      // Verify the Socket-BE API connection
      const worldError = this.requireWorld();
      if (worldError) {
        return worldError;
      }

      const {
        action = "build",
        centerX,
        centerY,
        centerZ,
        radius,
        height,
        material = "minecraft:stone",
        hollow = false,
        axis = "y",
        direction = "positive",
      } = args;

      // Support the action parameter (currently only 'build')
      if (action !== "build") {
        return this.createErrorResponse(
          `Unknown action: ${action}. Only 'build' is supported.`
        );
      }

      // Convert coordinates to integers
      const center = {
        x: Math.floor(centerX),
        y: Math.floor(centerY),
        z: Math.floor(centerZ),
      };

      // Validate Y coordinates
      if (center.y < -64 || center.y + height > 320) {
        return {
          success: false,
          message: "Paraboloid extends beyond valid Y coordinates (-64 to 320)",
        };
      }

      // Validate radius and height
      if (radius < 2 || radius > 50) {
        return {
          success: false,
          message: "Radius must be between 2 and 50",
        };
      }

      if (height < 1 || height > 50) {
        return {
          success: false,
          message: "Height must be between 1 and 50",
        };
      }

      // Normalize the block ID
      let blockId = material;
      if (!blockId.includes(":")) {
        blockId = `minecraft:${blockId}`;
      }

      const radiusInt = Math.round(radius);
      const heightInt = Math.round(height);

      // Calculate the paraboloid coordinates
      const positions = calculateParaboloidPositions(
        center,
        radiusInt,
        heightInt,
        direction as "up" | "down",
        hollow
      );

      // Execute the optimized build (limit check + optimized placement)
      return await this.runOptimizedBuild(
        positions,
        blockId,
        BUILD_LIMITS.PARABOLOID,
        {
          type: "paraboloid",
          center: center,
          radius: radiusInt,
          height: heightInt,
          material: blockId,
          hollow: hollow,
          axis: axis,
          direction: direction,
          apiUsed: "Socket-BE",
        }
      );
    } catch (error) {
      return {
        success: false,
        message: `Error building paraboloid: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
