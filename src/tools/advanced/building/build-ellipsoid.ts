import { BuildingTool } from "./building-tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";
import { calculateEllipsoidPositions } from "../../../utils/geometry/index.js";
import { BUILD_LIMITS } from "../../../utils/constants/build-limits.js";

/**
 * Tool for building ellipsoid structures
 *
 * @description
 * Builds an ellipsoid from a specified center point and the radii of the X, Y, and Z axes.
 * Unlike a sphere, having a different radius along each axis allows you to create
 * unique shapes such as egg shapes, flat domes, and stretched spheres.
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildEllipsoidTool();
 *
 * // Build a flat dome
 * await tool.execute({
 *   centerX: 0, centerY: 70, centerZ: 0,
 *   radiusX: 10, radiusY: 5, radiusZ: 10,
 *   material: "glass",
 *   hollow: true
 * });
 *
 * // Build a solid egg-shaped structure
 * await tool.execute({
 *   centerX: 50, centerY: 80, centerZ: 50,
 *   radiusX: 6, radiusY: 12, radiusZ: 8,
 *   material: "concrete",
 *   hollow: false
 * });
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export class BuildEllipsoidTool extends BuildingTool {
  readonly name = "build_ellipsoid";
  readonly description =
    "Build an ellipsoid (stretched/oval sphere) structure. Perfect for egg shapes, stretched domes, oval rooms, or artistic sculptures. Different radii create unique shapes. Example: radiusX=10, radiusY=5, radiusZ=10 creates a flattened dome";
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
      radiusX: {
        type: "number",
        description:
          "Width radius (east-west stretch). Large=wide shape, Small=narrow shape. Example: 10=wide, 5=narrow",
        minimum: 1,
        maximum: 50,
      },
      radiusY: {
        type: "number",
        description:
          "Height radius (vertical stretch). Large=tall shape, Small=flat shape. Example: 15=tall dome, 3=flat pancake",
        minimum: 1,
        maximum: 50,
      },
      radiusZ: {
        type: "number",
        description:
          "Depth radius (north-south stretch). Large=deep shape, Small=shallow shape. Example: 8=deep, 4=shallow",
        minimum: 1,
        maximum: 50,
      },
      material: {
        type: "string",
        description:
          "Block type to build with (e.g. stone, glass, concrete, wool for colorful sculptures)",
        default: "minecraft:stone",
      },
      hollow: {
        type: "boolean",
        description:
          "Make it hollow (true) for shell/room inside, or solid (false) for full ellipsoid sculpture",
        default: false,
      },
    },
    required: [
      "centerX",
      "centerY",
      "centerZ",
      "radiusX",
      "radiusY",
      "radiusZ",
    ],
  };

  /**
   * Builds an ellipsoid structure
   *
   * @param args - Build parameters
   * @param args.centerX - Center X coordinate (east-west center position)
   * @param args.centerY - Center Y coordinate (vertical center position)
   * @param args.centerZ - Center Z coordinate (north-south center position)
   * @param args.radiusX - Radius along the X axis (half the width, range 1-50)
   * @param args.radiusY - Radius along the Y axis (half the height, range 1-50)
   * @param args.radiusZ - Radius along the Z axis (half the depth, range 1-50)
   * @param args.material - Block material to use (default: "minecraft:stone")
   * @param args.hollow - Whether to make it hollow (default: false)
   * @returns Build execution result
   *
   * @throws If the X-axis radius is out of range (outside 1-50)
   * @throws If the Y-axis radius is out of range (outside 1-50)
   * @throws If the Z-axis radius is out of range (outside 1-50)
   * @throws If the ellipsoid exceeds the valid coordinate range
   * @throws If the block count exceeds the limit (more than 5000 blocks)
   *
   * @example
   * ```typescript
   * // Build a wide, low platform
   * const result = await tool.execute({
   *   centerX: 0, centerY: 65, centerZ: 0,
   *   radiusX: 15, radiusY: 3, radiusZ: 12,
   *   material: "stone_bricks",
   *   hollow: false
   * });
   *
   * if (result.success) {
   *   console.log(`Ellipsoid build complete: ${result.data.blocksPlaced} blocks placed`);
   * }
   * ```
   */
  async execute(args: {
    action?: string;
    centerX: number;
    centerY: number;
    centerZ: number;
    radiusX: number;
    radiusY: number;
    radiusZ: number;
    material?: string;
    hollow?: boolean;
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
          "Missing required arguments: centerX, centerY, centerZ, radiusX, radiusY, radiusZ"
        );
      }

      const {
        action = "build",
        centerX,
        centerY,
        centerZ,
        radiusX,
        radiusY,
        radiusZ,
        material = "minecraft:stone",
        hollow = false,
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

      const radiusXInt = Math.round(radiusX);
      const radiusYInt = Math.round(radiusY);
      const radiusZInt = Math.round(radiusZ);

      // Parameter validation
      if (radiusXInt < 1 || radiusXInt > 50) {
        return this.createErrorResponse("X radius must be between 1 and 50");
      }

      if (radiusYInt < 1 || radiusYInt > 50) {
        return this.createErrorResponse("Y radius must be between 1 and 50");
      }

      if (radiusZInt < 1 || radiusZInt > 50) {
        return this.createErrorResponse("Z radius must be between 1 and 50");
      }

      // Validate the coordinate range
      const minX = center.x - radiusXInt;
      const maxX = center.x + radiusXInt;
      const minY = center.y - radiusYInt;
      const maxY = center.y + radiusYInt;
      const minZ = center.z - radiusZInt;
      const maxZ = center.z + radiusZInt;

      if (
        !this.validateCoordinates(minX, minY, minZ) ||
        !this.validateCoordinates(maxX, maxY, maxZ)
      ) {
        return this.createErrorResponse(
          "Ellipsoid extends beyond valid coordinates"
        );
      }

      // Normalize the block ID
      const blockId = this.normalizeBlockId(material);

      // Calculate the ellipsoid coordinates
      const positions = calculateEllipsoidPositions(
        center,
        radiusXInt,
        radiusYInt,
        radiusZInt,
        hollow
      );

      // Execute optimized build (limit check + optimized placement)
      return await this.runOptimizedBuild(
        positions,
        blockId,
        BUILD_LIMITS.ELLIPSOID,
        {
          type: "ellipsoid",
          center: center,
          radiusX: radiusXInt,
          radiusY: radiusYInt,
          radiusZ: radiusZInt,
          material: blockId,
          hollow: hollow,
          apiUsed: "Socket-BE",
        }
      );
    } catch (error) {
      return this.createErrorResponse(
        `Error building ellipsoid: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
