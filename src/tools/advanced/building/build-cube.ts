import { BuildingTool } from "./building-tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";

import { calculateCubePositions } from "../../../utils/geometry/index.js";
import { DirectionalParams } from "../../../utils/integration/rotation-transformer.js";
import { BUILD_LIMITS } from "../../../utils/constants/build-limits.js";

type Direction = NonNullable<DirectionalParams["direction"]>;

const VALID_DIRECTIONS: readonly Direction[] = [
  "+x",
  "+y",
  "+z",
  "-x",
  "-y",
  "-z",
  "custom",
];

/**
 * Narrows an arbitrary direction string to the DirectionalParams union,
 * falling back to "+y" when the value is not a recognized direction.
 */
function normalizeDirection(direction: string): Direction {
  return (VALID_DIRECTIONS as readonly string[]).includes(direction)
    ? (direction as Direction)
    : "+y";
}

/**
 * Tool for building cube structures
 *
 * @description
 * Builds a solid or hollow cube between two specified points.
 * A volume limit (maximum 32768 blocks) applies to large block operations
 * to ensure safety and performance.
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildCubeTool();
 *
 * // Build a solid stone cube
 * await tool.execute({
 *   x1: 0, y1: 64, z1: 0,
 *   x2: 10, y2: 74, z2: 10,
 *   material: "stone",
 *   hollow: false
 * });
 *
 * // Build a hollow glass cube
 * await tool.execute({
 *   x1: 20, y1: 64, z1: 20,
 *   x2: 30, y2: 80, z2: 30,
 *   material: "glass",
 *   hollow: true
 * });
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export class BuildCubeTool extends BuildingTool {
  readonly name = "build_cube";
  readonly description =
    "Build CUBE/RECTANGLE: box, rectangle, wall, platform, room, house frame. Define with 2 corners (x1,y1,z1) to (x2,y2,z2). Coordinates can be positive or negative (e.g. x:-50, z:-100). Supports sequences for automation.";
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
          "Starting X coordinate (east-west, can be negative like -50)",
      },
      y1: {
        type: "number",
        description:
          "Starting Y coordinate (height, usually 64-100 for ground level)",
      },
      z1: {
        type: "number",
        description:
          "Starting Z coordinate (north-south, can be negative like -100)",
      },
      x2: {
        type: "number",
        description: "Ending X coordinate (east-west, can be negative)",
      },
      y2: {
        type: "number",
        description:
          "Ending Y coordinate (height, can be higher than y1 for tall structures)",
      },
      z2: {
        type: "number",
        description: "Ending Z coordinate (north-south, can be negative)",
      },
      material: {
        type: "string",
        description: "Block material to use",
        default: "minecraft:stone",
      },
      hollow: {
        type: "boolean",
        description: "Create hollow cube (default: false)",
        default: false,
      },
      direction: {
        type: "string",
        description:
          "Orientation direction: +x, +y, +z, -x, -y, -z, or custom for advanced rotation",
        enum: ["+x", "+y", "+z", "-x", "-y", "-z", "custom"],
        default: "+y",
      },
    },
    required: ["x1", "y1", "z1", "x2", "y2", "z2"],
  };

  /**
   * Builds a cube structure
   *
   * @param args - Build parameters
   * @param args.x1 - Start point X coordinate
   * @param args.y1 - Start point Y coordinate
   * @param args.z1 - Start point Z coordinate
   * @param args.x2 - End point X coordinate
   * @param args.y2 - End point Y coordinate
   * @param args.z2 - End point Z coordinate
   * @param args.material - Block material to use (default: "minecraft:stone")
   * @param args.hollow - Whether to make it hollow (default: false)
   * @returns Build execution result
   *
   * @throws If Y coordinates are out of range
   * @throws If volume exceeds the limit (more than 32768 blocks)
   *
   * @example
   * ```typescript
   * // Build a small stone house
   * const result = await tool.execute({
   *   x1: 0, y1: 64, z1: 0,
   *   x2: 5, y2: 68, z2: 5,
   *   material: "cobblestone",
   *   hollow: true
   * });
   *
   * if (result.success) {
   *   console.log(`Build complete: ${result.data.volume} blocks used`);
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
    hollow?: boolean;
    direction?: string;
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
        hollow = false,
        direction = "+y",
      } = args;

      // Support the action parameter (currently only 'build')
      if (action !== "build") {
        return this.createErrorResponse(
          `Unknown action: ${action}. Only 'build' is supported.`
        );
      }

      // Convert coordinates to integers
      const coords = {
        x1: Math.floor(x1),
        y1: Math.floor(y1),
        z1: Math.floor(z1),
        x2: Math.floor(x2),
        y2: Math.floor(y2),
        z2: Math.floor(z2),
      };

      // Validate Y coordinates
      if (
        coords.y1 < -64 ||
        coords.y1 > 320 ||
        coords.y2 < -64 ||
        coords.y2 > 320
      ) {
        return {
          success: false,
          message: "Y coordinates must be between -64 and 320",
        };
      }

      // Validate the range
      const volume =
        Math.abs(coords.x2 - coords.x1 + 1) *
        Math.abs(coords.y2 - coords.y1 + 1) *
        Math.abs(coords.z2 - coords.z1 + 1);
      if (volume > 32768) {
        return {
          success: false,
          message: "Volume too large (maximum 32768 blocks)",
        };
      }

      // Verify Socket-BE API connection
      const worldError = this.requireWorld();
      if (worldError) {
        return worldError;
      }

      // Normalize the block ID
      let blockId = material;
      if (!blockId.includes(":")) {
        blockId = `minecraft:${blockId}`;
      }

      // Calculate the cube coordinates
      const corner1 = { x: coords.x1, y: coords.y1, z: coords.z1 };
      const corner2 = { x: coords.x2, y: coords.y2, z: coords.z2 };
      const positions = calculateCubePositions(corner1, corner2, hollow);

      // Direction specification parameters
      const directionalParams: DirectionalParams = {
        direction: normalizeDirection(direction),
      };

      // Execute optimized build (limit check + rotation supported)
      return await this.runOptimizedBuild(
        positions,
        blockId,
        BUILD_LIMITS.CUBE,
        {
          type: "cube",
          from: corner1,
          to: corner2,
          material: blockId,
          hollow: hollow,
          direction: direction,
          apiUsed: "Socket-BE",
        },
        directionalParams
      );
    } catch (error) {
      return {
        success: false,
        message: `Error building cube: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
