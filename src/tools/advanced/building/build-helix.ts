import { BuildingTool } from "./building-tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";
import { calculateHelixPositions } from "../../../utils/geometry/index.js";
import { BUILD_LIMITS } from "../../../utils/constants/build-limits.js";

/**
 * Tool for building helix (spiral) structures
 *
 * @description
 * Builds a spiral structure from a specified center point, radius, height, and number of turns.
 * Ideal for spiral structures such as spiral staircases, DNA models, and corkscrew towers.
 * It achieves a continuous structure using 3D spiral drawing based on the Bresenham algorithm.
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildHelixTool();
 *
 * // Build a clockwise spiral staircase
 * await tool.execute({
 *   centerX: 0, centerY: 64, centerZ: 0,
 *   radius: 5, height: 20, turns: 3,
 *   material: "oak_stairs",
 *   clockwise: true
 * });
 *
 * // Build a counter-clockwise DNA model
 * await tool.execute({
 *   centerX: 50, centerY: 70, centerZ: 50,
 *   radius: 3, height: 15, turns: 2.5,
 *   material: "glowstone",
 *   clockwise: false
 * });
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export class BuildHelixTool extends BuildingTool {
  readonly name = "build_helix";
  readonly description =
    "Build HELIX/SPIRAL: spiral staircase, corkscrew, DNA model, twisted tower. Requires: centerX,centerY,centerZ,radius,height,turns. Optional: axis,direction,chirality";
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
        description: "Bottom Y coordinate",
      },
      centerZ: {
        type: "number",
        description: "Center Z coordinate",
      },
      radius: {
        type: "number",
        description:
          "How wide the spiral is (distance from center). Small spiral=3, Medium=8, Large=15. Larger radius = wider staircases",
        minimum: 1,
        maximum: 50,
      },
      height: {
        type: "number",
        description:
          "How tall the spiral is (total vertical height). Short=10, Medium=25, Tall=50. Each turn uses height/turns blocks vertically",
        minimum: 2,
        maximum: 100,
      },
      turns: {
        type: "number",
        description:
          "How many complete rotations. Few turns=gentle slope (1-2), Many turns=steep spiral (5-10). 0.5=half turn, 1.5=one and half turns",
        minimum: 0.5,
        maximum: 20,
      },
      material: {
        type: "string",
        description:
          "Block type to build with (e.g. stairs for actual staircases, stone for pillars, glowstone for decorative spirals)",
        default: "minecraft:stone",
      },
      clockwise: {
        type: "boolean",
        description:
          "Rotation direction: true=clockwise (right-hand spiral), false=counter-clockwise (left-hand spiral)",
        default: true,
      },
      axis: {
        type: "string",
        description:
          "Helix axis direction: x (east-west), y (up-down), z (north-south)",
        enum: ["x", "y", "z"],
        default: "y",
      },
      direction: {
        type: "string",
        description: "Growth direction along axis: positive or negative",
        enum: ["positive", "negative"],
        default: "positive",
      },
      chirality: {
        type: "string",
        description:
          "Helix handedness: right (clockwise from growth direction), left (counter-clockwise)",
        enum: ["right", "left"],
        default: "right",
      },
    },
    required: ["centerX", "centerY", "centerZ", "radius", "height", "turns"],
  };

  /**
   * Builds a helix (spiral) structure
   *
   * @param args - Build parameters
   * @param args.centerX - Center X coordinate (east-west center position)
   * @param args.centerY - Center Y coordinate (starting height, the bottom of the spiral)
   * @param args.centerZ - Center Z coordinate (north-south center position)
   * @param args.radius - Spiral radius (distance from the center, range 1-50)
   * @param args.height - Spiral height (overall height, range 2-100)
   * @param args.turns - Number of complete turns (range 0.5-20, 0.5 is a half turn)
   * @param args.material - Block material to use (default: "minecraft:stone")
   * @param args.clockwise - Rotation direction (true: clockwise, false: counter-clockwise, default: true)
   * @returns Build execution result
   *
   * @throws If the radius is out of range (outside 1-50)
   * @throws If the height is out of range (outside 2-100)
   * @throws If the number of turns is out of range (outside 0.5-20)
   * @throws If the helix exceeds the valid coordinate range
   * @throws If the block count exceeds the limit (more than 5000 blocks)
   *
   * @example
   * ```typescript
   * // Build a tight spiral tower
   * const result = await tool.execute({
   *   centerX: 100, centerY: 64, centerZ: 100,
   *   radius: 4, height: 25, turns: 5,
   *   material: "cobblestone",
   *   clockwise: true
   * });
   *
   * if (result.success) {
   *   console.log(`Helix build complete: ${result.data.blocksPlaced} blocks placed`);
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
    turns: number;
    material?: string;
    clockwise?: boolean;
    axis?: "x" | "y" | "z";
    direction?: "positive" | "negative";
    chirality?: "right" | "left";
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
          "Missing required arguments: centerX, centerY, centerZ, radius, height, turns"
        );
      }

      const {
        action = "build",
        centerX,
        centerY,
        centerZ,
        radius,
        height,
        turns,
        material = "minecraft:stone",
        clockwise = true,
        axis = "y",
        direction = "positive",
        chirality = "right",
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
      if (radiusInt < 1 || radiusInt > 50) {
        return this.createErrorResponse("Radius must be between 1 and 50");
      }

      if (heightInt < 2 || heightInt > 100) {
        return this.createErrorResponse("Height must be between 2 and 100");
      }

      if (turns < 0.5 || turns > 20) {
        return this.createErrorResponse("Turns must be between 0.5 and 20");
      }

      // Validate the coordinate range (per-axis handling)
      let minX, maxX, minY, maxY, minZ, maxZ;

      switch (axis) {
        case "x":
          minX = center.x;
          maxX = center.x + heightInt - 1;
          minY = center.y - radiusInt;
          maxY = center.y + radiusInt;
          minZ = center.z - radiusInt;
          maxZ = center.z + radiusInt;
          break;
        case "z":
          minX = center.x - radiusInt;
          maxX = center.x + radiusInt;
          minY = center.y - radiusInt;
          maxY = center.y + radiusInt;
          minZ = center.z;
          maxZ = center.z + heightInt - 1;
          break;
        case "y":
        default:
          minX = center.x - radiusInt;
          maxX = center.x + radiusInt;
          minY = center.y;
          maxY = center.y + heightInt - 1;
          minZ = center.z - radiusInt;
          maxZ = center.z + radiusInt;
          break;
      }

      if (
        !this.validateCoordinates(minX, minY, minZ) ||
        !this.validateCoordinates(maxX, maxY, maxZ)
      ) {
        return this.createErrorResponse(
          "Helix extends beyond valid coordinates"
        );
      }

      // Normalize the block ID
      const blockId = this.normalizeBlockId(material);

      // Calculate the spiral coordinates
      const positions = calculateHelixPositions(
        center,
        heightInt,
        radiusInt,
        turns,
        axis as "x" | "y" | "z"
      );

      // Execute optimized build (limit check + optimized placement)
      return await this.runOptimizedBuild(
        positions,
        blockId,
        BUILD_LIMITS.HELIX,
        {
          type: "helix",
          center: center,
          radius: radiusInt,
          height: heightInt,
          turns: turns,
          material: blockId,
          clockwise: clockwise,
          axis: axis,
          direction: direction,
          chirality: chirality,
          apiUsed: "Socket-BE",
        }
      );
    } catch (error) {
      return this.createErrorResponse(
        `Error building helix: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
