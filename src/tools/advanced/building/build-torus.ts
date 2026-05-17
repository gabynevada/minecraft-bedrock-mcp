import { BuildingTool } from "./building-tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";
import { calculateTorusPositions } from "../../../utils/geometry/index.js";
import { BUILD_LIMITS } from "../../../utils/constants/build-limits.js";

/**
 * Tool for building torus (donut-shaped) structures
 *
 * @description
 * Builds a torus from the given center point, major radius, and minor radius.
 * Ideal for ring-shaped structures such as donuts, rings, circular fountains,
 * and arena seating, using the mathematical torus equation to produce an
 * accurate shape.
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildTorusTool();
 *
 * // Build a large stone ring
 * await tool.execute({
 *   centerX: 0, centerY: 70, centerZ: 0,
 *   majorRadius: 15, minorRadius: 4,
 *   material: "stone",
 *   hollow: false
 * });
 *
 * // Build a hollow glass decorative ring
 * await tool.execute({
 *   centerX: 50, centerY: 80, centerZ: 50,
 *   majorRadius: 8, minorRadius: 2,
 *   material: "glass",
 *   hollow: true
 * });
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export class BuildTorusTool extends BuildingTool {
  readonly name = "build_torus";
  readonly description =
    "Build TORUS: donut, ring, circular fountain, arena seating, portal. Requires: centerX,centerY,centerZ,majorRadius,minorRadius. Optional: axis";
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
        description: "Center X coordinate",
      },
      centerY: {
        type: "number",
        description: "Center Y coordinate",
      },
      centerZ: {
        type: "number",
        description: "Center Z coordinate",
      },
      majorRadius: {
        type: "number",
        description:
          "Outer ring size (how big the overall donut is). Small ring=8, Medium ring=15, Large ring=30. This determines the donut hole size",
        minimum: 3,
        maximum: 50,
      },
      minorRadius: {
        type: "number",
        description:
          "Tube thickness (how thick the donut ring is). Thin tube=2, Medium tube=4, Thick tube=8. Must be smaller than majorRadius",
        minimum: 1,
        maximum: 20,
      },
      material: {
        type: "string",
        description:
          "Block type to build with (e.g. stone for foundations, glass for decorative rings, water for fountains)",
        default: "minecraft:stone",
      },
      hollow: {
        type: "boolean",
        description:
          "Make it hollow (true) for ring shell only, or solid (false) for full torus structure",
        default: false,
      },
      axis: {
        type: "string",
        description:
          "Torus axis (normal to the plane): x (YZ-plane torus), y (XZ-plane torus), z (XY-plane torus)",
        enum: ["x", "y", "z"],
        default: "y",
      },
    },
    required: ["centerX", "centerY", "centerZ", "majorRadius", "minorRadius"],
  };

  /**
   * Builds a torus (donut-shaped) structure
   *
   * @param args - Build parameters
   * @param args.centerX - Center X coordinate (east-west center position)
   * @param args.centerY - Center Y coordinate (vertical center position)
   * @param args.centerZ - Center Z coordinate (north-south center position)
   * @param args.majorRadius - Major radius (size of the ring, range 3-50)
   * @param args.minorRadius - Minor radius (tube thickness, range 1-20, must be smaller than majorRadius)
   * @param args.material - Block material to use (default: "minecraft:stone")
   * @param args.hollow - Whether to make it hollow (default: false)
   * @returns Build execution result
   *
   * @throws When the major radius is out of range (outside 3-50)
   * @throws When the minor radius is out of range (outside 1-20)
   * @throws When the minor radius is greater than or equal to the major radius
   * @throws When the torus exceeds the valid coordinate range
   * @throws When the block count exceeds the limit (over 5000 blocks)
   *
   * @example
   * ```typescript
   * // Build hollow arena seating
   * const result = await tool.execute({
   *   centerX: 0, centerY: 65, centerZ: 0,
   *   majorRadius: 20, minorRadius: 3,
   *   material: "stone_brick_stairs",
   *   hollow: true
   * });
   *
   * if (result.success) {
   *   console.log(`Torus build complete: ${result.data.blocksPlaced} blocks placed`);
   * }
   * ```
   */
  async execute(args: {
    action?: string;
    centerX: number;
    centerY: number;
    centerZ: number;
    majorRadius: number;
    minorRadius: number;
    material?: string;
    hollow?: boolean;
    axis?: "x" | "y" | "z";
  }): Promise<ToolCallResult> {
    try {
      // Verify the Socket-BE API connection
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
          "Missing required arguments: centerX, centerY, centerZ, majorRadius, minorRadius"
        );
      }

      const {
        action = "build",
        centerX,
        centerY,
        centerZ,
        majorRadius,
        minorRadius,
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

      const majorRadiusInt = Math.round(majorRadius);
      const minorRadiusInt = Math.round(minorRadius);

      // Validate parameters
      if (majorRadiusInt < 3 || majorRadiusInt > 50) {
        return this.createErrorResponse(
          "Major radius must be between 3 and 50"
        );
      }

      if (minorRadiusInt < 1 || minorRadiusInt > 20) {
        return this.createErrorResponse(
          "Minor radius must be between 1 and 20"
        );
      }

      if (minorRadiusInt >= majorRadiusInt) {
        return this.createErrorResponse(
          "Minor radius must be smaller than major radius"
        );
      }

      // Validate the coordinate range
      const totalRadius = majorRadiusInt + minorRadiusInt;
      const minX = center.x - totalRadius;
      const maxX = center.x + totalRadius;
      const minY = center.y - minorRadiusInt;
      const maxY = center.y + minorRadiusInt;
      const minZ = center.z - totalRadius;
      const maxZ = center.z + totalRadius;

      if (
        !this.validateCoordinates(minX, minY, minZ) ||
        !this.validateCoordinates(maxX, maxY, maxZ)
      ) {
        return this.createErrorResponse(
          "Torus extends beyond valid coordinates"
        );
      }

      // Normalize the block ID
      const blockId = this.normalizeBlockId(material);

      // Calculate the torus coordinates
      const positions = calculateTorusPositions(
        center,
        majorRadiusInt,
        minorRadiusInt,
        hollow
      );

      // Execute the optimized build (limit check + optimized placement)
      return await this.runOptimizedBuild(
        positions,
        blockId,
        BUILD_LIMITS.TORUS,
        {
          type: "torus",
          center: center,
          majorRadius: majorRadiusInt,
          minorRadius: minorRadiusInt,
          material: blockId,
          hollow: hollow,
          axis: axis,
          apiUsed: "Socket-BE",
        }
      );
    } catch (error) {
      return this.createErrorResponse(
        `Error building torus: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
