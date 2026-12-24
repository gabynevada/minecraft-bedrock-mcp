import { z } from "zod";
import { toolInputMetadata } from "../../schema-helpers.js";
import { BuildingTool } from "./building-tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";
import { calculateSpherePositions } from "../../../utils/geometry/index.js";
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

const inputFields = {
  action: z.enum(["build"]).describe("Build action to perform").optional(),
  centerX: z
    .number()
    .describe("Center X coordinate (east-west position of sphere center)"),
  centerY: z
    .number()
    .describe(
      "Center Y coordinate (height/vertical position of sphere center, typically 64-100)"
    ),
  centerZ: z
    .number()
    .describe("Center Z coordinate (north-south position of sphere center)"),
  radius: z
    .number()
    .min(1)
    .max(20)
    .describe(
      "Radius of the sphere in blocks (how big the sphere is). Small: 3-5, Medium: 8-12, Large: 15-20"
    ),
  material: z
    .string()
    .describe(
      "Block type to build with (e.g. stone, glass, wool, concrete, etc.)"
    )
    .optional(),
  hollow: z
    .boolean()
    .describe(
      "Make it hollow (true) for sphere shell/dome, or solid (false) for full sphere"
    )
    .optional(),
  direction: z
    .enum(["+x", "+y", "+z", "-x", "-y", "-z", "custom"])
    .describe(
      "Orientation direction: +x, +y, +z, -x, -y, -z, or custom for advanced rotation"
    )
    .optional(),
};

/**
 * Tool for building spherical structures
 *
 * @description
 * Builds a sphere or hollow sphere from the given center point and radius.
 * Uses the three-dimensional sphere equation to generate an accurate shape,
 * with a radius limit (maximum 20 blocks) to ensure safety and performance.
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildSphereTool();
 *
 * // Build a solid stone sphere
 * await tool.execute({
 *   centerX: 100, centerY: 70, centerZ: 200,
 *   radius: 10,
 *   material: "stone",
 *   hollow: false
 * });
 *
 * // Build a hollow glass sphere (dome)
 * await tool.execute({
 *   centerX: 150, centerY: 80, centerZ: 250,
 *   radius: 8,
 *   material: "glass",
 *   hollow: true
 * });
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export class BuildSphereTool extends BuildingTool {
  readonly name = "build_sphere";
  readonly description =
    "Build SPHERE: ball, dome, round structure, planet, orb. Specify center (centerX,centerY,centerZ) + radius. Coordinates can be positive or negative (e.g. centerX:-25, centerZ:-75). Perfect for domes, decorations, planets, bubbles.";
  override readonly nativeInputSchema = z.object(inputFields).strict();
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  /**
   * Builds a spherical structure
   *
   * @param args - Build parameters
   * @param args.centerX - Sphere center X coordinate (east-west position)
   * @param args.centerY - Sphere center Y coordinate (height, typically 64-100)
   * @param args.centerZ - Sphere center Z coordinate (north-south position)
   * @param args.radius - Sphere radius (in blocks, range 1-20)
   * @param args.material - Block material to use (default: "minecraft:stone")
   * @param args.hollow - Whether to make it hollow (default: false)
   * @returns Build execution result
   *
   * @throws When the Y coordinate is out of range
   * @throws When the radius exceeds the limit (outside 1-20)
   * @throws When the block count exceeds the limit (over 1000 blocks)
   *
   * @example
   * ```typescript
   * // Build a small dome-shaped shelter
   * const result = await tool.execute({
   *   centerX: 0, centerY: 70, centerZ: 0,
   *   radius: 5,
   *   material: "cobblestone",
   *   hollow: true
   * });
   *
   * if (result.success) {
   *   console.log(`Sphere build complete: ${result.data.blocksPlaced} blocks placed`);
   * }
   * ```
   */
  async execute(args: {
    action?: string;
    centerX: number;
    centerY: number;
    centerZ: number;
    radius: number;
    material?: string;
    hollow?: boolean;
    direction?: string;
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
      const center = {
        x: Math.floor(centerX),
        y: Math.floor(centerY),
        z: Math.floor(centerZ),
      };

      // Validate Y coordinates
      if (
        center.y - Math.floor(radius) < -64 ||
        center.y + Math.floor(radius) > 319
      ) {
        return {
          success: false,
          message: "Sphere extends beyond valid Y coordinates (-64 to 319)",
        };
      }

      if (
        !this.validateCoordinates(
          center.x - radius,
          center.y,
          center.z - radius
        ) ||
        !this.validateCoordinates(
          center.x + radius,
          center.y,
          center.z + radius
        )
      ) {
        return this.createErrorResponse(
          "Sphere extends beyond valid coordinates"
        );
      }

      // Validate the radius
      if (radius < 1 || radius > 20) {
        return {
          success: false,
          message: "Radius must be between 1 and 20",
        };
      }

      // Normalize the block ID
      let blockId = material;
      if (!blockId.includes(":")) {
        blockId = `minecraft:${blockId}`;
      }

      // Calculate the sphere coordinates
      const positions = calculateSpherePositions(center, radius, hollow);

      // Direction specification parameters
      const directionalParams: DirectionalParams = {
        direction: normalizeDirection(direction),
      };

      // Execute the optimized build (limit check + rotation support)
      return await this.runOptimizedBuild(
        positions,
        blockId,
        BUILD_LIMITS.SPHERE,
        {
          type: "sphere",
          center: center,
          radius: radius,
          material: blockId,
          hollow: hollow,
          direction: direction,
          apiUsed: "Socket-BE",
        },
        directionalParams
      );
    } catch (error) {
      return this.createErrorResponse(
        `Error building sphere: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }
}
