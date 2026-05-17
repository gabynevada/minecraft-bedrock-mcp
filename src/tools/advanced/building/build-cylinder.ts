import { BuildingTool } from "./building-tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";
import { calculateCylinderPositions } from "../../../utils/geometry/index.js";
import { BUILD_LIMITS } from "../../../utils/constants/build-limits.js";

/**
 * Tool for building cylinder structures
 *
 * @description
 * Builds a cylinder structure from a specified center point, radius, and height.
 * Ideal for cylindrical structures such as towers, pillars, chimneys, and pipes,
 * and it can extend along any of the X, Y, or Z axes.
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildCylinderTool();
 *
 * // Build a vertical stone tower
 * await tool.execute({
 *   centerX: 0, centerY: 64, centerZ: 0,
 *   radius: 5, height: 20,
 *   material: "stone",
 *   hollow: false, axis: "y"
 * });
 *
 * // Build a horizontal hollow pipe
 * await tool.execute({
 *   centerX: 20, centerY: 70, centerZ: 20,
 *   radius: 3, height: 15,
 *   material: "iron_block",
 *   hollow: true, axis: "x"
 * });
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export class BuildCylinderTool extends BuildingTool {
  readonly name = "build_cylinder";
  readonly description =
    "Build CYLINDER: tower, pillar, column, chimney, pipe, tube. Requires: centerX,centerY,centerZ,radius,height. Optional: axis";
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
          "Center X coordinate (east-west position where the cylinder will be centered)",
      },
      centerY: {
        type: "number",
        description:
          "Bottom Y coordinate (ground level height where cylinder starts, typically 64)",
      },
      centerZ: {
        type: "number",
        description:
          "Center Z coordinate (north-south position where the cylinder will be centered)",
      },
      radius: {
        type: "number",
        description:
          "Radius in blocks (how wide the cylinder is). Thin: 2-4, Medium: 5-10, Wide: 15-30",
        minimum: 1,
        maximum: 30,
      },
      height: {
        type: "number",
        description:
          "Height in blocks (how tall the cylinder is). Short: 5-10, Medium: 15-25, Tall: 30-50",
        minimum: 1,
        maximum: 50,
      },
      material: {
        type: "string",
        description:
          "Block type to build with (e.g. stone, brick, concrete, wood, etc.)",
        default: "minecraft:stone",
      },
      hollow: {
        type: "boolean",
        description:
          "Make it hollow (true) for cylinder shell/walls only, or solid (false) for full cylinder",
        default: false,
      },
      axis: {
        type: "string",
        description:
          "Direction the cylinder extends: y=vertical (normal tower), x=horizontal east-west, z=horizontal north-south",
        enum: ["y", "x", "z"],
        default: "y",
      },
    },
    required: ["centerX", "centerY", "centerZ", "radius", "height"],
  };

  /**
   * Builds a cylinder structure
   *
   * @param args - Build parameters
   * @param args.centerX - Center X coordinate (east-west center position)
   * @param args.centerY - Center Y coordinate (height; 64 is typically ground level)
   * @param args.centerZ - Center Z coordinate (north-south center position)
   * @param args.radius - Cylinder radius (in blocks, range 1-30)
   * @param args.height - Cylinder height (in blocks, range 1-50)
   * @param args.material - Block material to use (default: "minecraft:stone")
   * @param args.hollow - Whether to make it hollow (default: false)
   * @param args.axis - Direction the cylinder extends ("y": vertical, "x": east-west, "z": north-south, default: "y")
   * @returns Build execution result
   *
   * @throws If the radius is out of range (outside 1-30)
   * @throws If the height is out of range (outside 1-50)
   * @throws If axis is an invalid value
   * @throws If the cylinder exceeds the valid coordinate range
   * @throws If the block count exceeds the limit (more than 5000 blocks)
   *
   * @example
   * ```typescript
   * // Build a tall hollow tower
   * const result = await tool.execute({
   *   centerX: 100, centerY: 64, centerZ: 100,
   *   radius: 8, height: 30,
   *   material: "cobblestone",
   *   hollow: true, axis: "y"
   * });
   *
   * if (result.success) {
   *   console.log(`Cylinder build complete: ${result.data.blocksPlaced} blocks placed`);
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
    axis?: string;
  }): Promise<ToolCallResult> {
    try {
      // Verify Socket-BE API connection
      const worldError = this.requireWorld();
      if (worldError) {
        return worldError;
      }

      // Basic argument validation
      if (!args || typeof args !== "object") {
        return this.createErrorResponse("Invalid arguments provided");
      }

      if (!this.validateArgs(args)) {
        return this.createErrorResponse(
          "Missing required arguments: centerX, centerY, centerZ, radius, height"
        );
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
      } = args;

      // Support the action parameter (currently only 'build')
      if (action !== "build") {
        return this.createErrorResponse(
          `Unknown action: ${action}. Only 'build' is supported.`
        );
      }

      // Convert coordinates to integers
      const center = {
        x: this.normalizeCoordinate(centerX),
        y: this.normalizeCoordinate(centerY),
        z: this.normalizeCoordinate(centerZ),
      };

      const radiusInt = Math.round(radius);
      const heightInt = Math.round(height);

      // Parameter validation
      if (radiusInt < 1 || radiusInt > 30) {
        return this.createErrorResponse("Radius must be between 1 and 30");
      }

      if (heightInt < 1 || heightInt > 50) {
        return this.createErrorResponse("Height must be between 1 and 50");
      }

      if (!["x", "y", "z"].includes(axis)) {
        return this.createErrorResponse("Axis must be x, y, or z");
      }

      // Coordinate validation (check the range depending on the axis)
      let minX = center.x,
        maxX = center.x;
      let minY = center.y,
        maxY = center.y;
      let minZ = center.z,
        maxZ = center.z;

      if (axis === "y") {
        minX = center.x - radiusInt;
        maxX = center.x + radiusInt;
        minY = center.y;
        maxY = center.y + heightInt - 1;
        minZ = center.z - radiusInt;
        maxZ = center.z + radiusInt;
      } else if (axis === "x") {
        minX = center.x;
        maxX = center.x + heightInt - 1;
        minY = center.y - radiusInt;
        maxY = center.y + radiusInt;
        minZ = center.z - radiusInt;
        maxZ = center.z + radiusInt;
      } else if (axis === "z") {
        minX = center.x - radiusInt;
        maxX = center.x + radiusInt;
        minY = center.y - radiusInt;
        maxY = center.y + radiusInt;
        minZ = center.z;
        maxZ = center.z + heightInt - 1;
      }

      if (
        !this.validateCoordinates(minX, minY, minZ) ||
        !this.validateCoordinates(maxX, maxY, maxZ)
      ) {
        return this.createErrorResponse(
          "Cylinder extends beyond valid coordinates"
        );
      }

      // Normalize the block ID
      const blockId = this.normalizeBlockId(material);

      // Calculate the cylinder coordinates
      const positions = calculateCylinderPositions(
        center,
        radiusInt,
        heightInt,
        axis as "x" | "y" | "z",
        hollow
      );

      // Execute optimized build (limit check + optimized placement)
      return await this.runOptimizedBuild(
        positions,
        blockId,
        BUILD_LIMITS.CYLINDER,
        {
          type: "cylinder",
          center: center,
          radius: radiusInt,
          height: heightInt,
          axis: axis,
          hollow: hollow,
          material: blockId,
          apiUsed: "Socket-BE",
        }
      );
    } catch (error) {
      return this.createErrorResponse(
        `Error building cylinder: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
