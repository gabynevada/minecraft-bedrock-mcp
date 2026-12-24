import { z } from "zod";
import { toolInputMetadata } from "../../schema-helpers.js";
import { BuildingTool } from "./building-tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";
import { calculateHyperboloidPositions } from "../../../utils/geometry/index.js";
import { BUILD_LIMITS } from "../../../utils/constants/build-limits.js";

const inputFields = {
  action: z.enum(["build"]).describe("Build action to perform").optional(),
  centerX: z
    .number()
    .describe(
      "Center X coordinate (east-west position of hyperboloid base center)"
    ),
  centerY: z
    .number()
    .describe(
      "Center Y coordinate (height/vertical position of hyperboloid base, typically 64-100)"
    ),
  centerZ: z
    .number()
    .describe(
      "Center Z coordinate (north-south position of hyperboloid base center)"
    ),
  baseRadius: z
    .number()
    .min(3)
    .max(50)
    .describe(
      "Radius at the base in blocks. Small: 5-8, Medium: 10-15, Large: 20-30"
    ),
  waistRadius: z
    .number()
    .min(1)
    .max(30)
    .describe(
      "Radius at the narrowest point (waist) in blocks. Should be smaller than baseRadius"
    ),
  height: z
    .number()
    .min(4)
    .max(100)
    .describe(
      "Total height of the hyperboloid in blocks. Small: 10-15, Medium: 20-30, Large: 40-60"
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
      "Make it hollow (true) for tower shell, or solid (false) for full hyperboloid"
    )
    .optional(),
  axis: z
    .enum(["x", "y", "z"])
    .describe(
      "Hyperboloid axis direction: x (east-west), y (up-down), z (north-south)"
    )
    .optional(),
};

/**
 * Tool for building hyperboloid (cooling-tower-shaped) structures
 *
 * @description
 * Builds a hyperboloid from a specified base radius, waist radius, and height.
 * Ideal for structures with distinctive shapes such as cooling towers, hourglasses,
 * and chain-shaped towers, generating accurate shapes using the mathematical
 * hyperboloid equation.
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildHyperboloidTool();
 *
 * // Build a solid cooling-tower-shaped tower
 * await tool.execute({
 *   centerX: 0, centerY: 64, centerZ: 0,
 *   baseRadius: 12, waistRadius: 6, height: 30,
 *   material: "concrete",
 *   hollow: false
 * });
 *
 * // Build a hollow decorative chain-shaped structure
 * await tool.execute({
 *   centerX: 50, centerY: 70, centerZ: 50,
 *   baseRadius: 8, waistRadius: 3, height: 20,
 *   material: "glass",
 *   hollow: true
 * });
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export class BuildHyperboloidTool extends BuildingTool {
  readonly name = "build_hyperboloid";
  readonly description =
    "Build HYPERBOLOID: cooling tower, hourglass, nuclear tower. Requires: centerX,centerY,centerZ,baseRadius,waistRadius,height. Optional: axis";
  override readonly nativeInputSchema = z.object(inputFields).strict();
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

  /**
   * Builds a hyperboloid (cooling-tower-shaped) structure
   *
   * @param args - Build parameters
   * @param args.centerX - Center X coordinate (east-west base center position)
   * @param args.centerY - Center Y coordinate (base height, typically 64-100)
   * @param args.centerZ - Center Z coordinate (north-south base center position)
   * @param args.baseRadius - Radius of the base section (in blocks, range 3-50)
   * @param args.waistRadius - Radius at the waist (narrowest point) (smaller than baseRadius, range 1-30)
   * @param args.height - Height of the hyperboloid (in blocks, range 4-100)
   * @param args.material - Block material to use (default: "minecraft:stone")
   * @param args.hollow - Whether to make it hollow (default: false)
   * @returns Build execution result
   *
   * @throws If the Y coordinate is out of range (outside -64 to 320)
   * @throws If the base radius is out of range (outside 3-50)
   * @throws If the waist radius is out of range (outside 1-30)
   * @throws If the waist radius is greater than or equal to the base radius
   * @throws If the height is out of range (outside 4-100)
   * @throws If the block count exceeds the limit (more than 5000 blocks)
   *
   * @example
   * ```typescript
   * // Build a small decorative chain-shaped structure
   * const result = await tool.execute({
   *   centerX: 0, centerY: 70, centerZ: 0,
   *   baseRadius: 6, waistRadius: 2, height: 15,
   *   material: "quartz_block",
   *   hollow: true
   * });
   *
   * if (result.success) {
   *   console.log(`Hyperboloid build complete: ${result.data.blocksPlaced} blocks placed`);
   * }
   * ```
   */
  async execute(args: {
    action?: string;
    centerX: number;
    centerY: number;
    centerZ: number;
    baseRadius: number;
    waistRadius: number;
    height: number;
    material?: string;
    hollow?: boolean;
    axis?: "x" | "y" | "z";
  }): Promise<ToolCallResult> {
    try {
      // Verify Socket-BE API connection
      const worldError = this.requireWorld();
      if (worldError) {
        return worldError;
      }

      const {
        action = "build",
        centerX,
        centerY,
        centerZ,
        baseRadius,
        waistRadius,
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
        x: Math.floor(centerX),
        y: Math.floor(centerY),
        z: Math.floor(centerZ),
      };

      // Parameter validation
      if (baseRadius < 3 || baseRadius > 50) {
        return {
          success: false,
          message: "Base radius must be between 3 and 50",
        };
      }

      if (waistRadius < 1 || waistRadius > 30) {
        return {
          success: false,
          message: "Waist radius must be between 1 and 30",
        };
      }

      if (waistRadius >= baseRadius) {
        return {
          success: false,
          message: "Waist radius must be smaller than base radius",
        };
      }

      if (height < 4 || height > 100) {
        return {
          success: false,
          message: "Height must be between 4 and 100",
        };
      }

      // Normalize the block ID
      let blockId = material;
      if (!blockId.includes(":")) {
        blockId = `minecraft:${blockId}`;
      }

      const baseRadiusInt = Math.round(baseRadius);
      const waistRadiusInt = Math.round(waistRadius);
      const heightInt = Math.round(height);

      // The ends are wider than the base radius, which is their distance from the
      // curve's own axis at the waist.
      const reach = Math.floor(Math.hypot(baseRadiusInt, waistRadiusInt));
      if (!this.fitsAlongAxis(center, axis, 0, heightInt - 1, reach)) {
        return this.createErrorResponse(
          "Hyperboloid extends beyond valid coordinates"
        );
      }

      // Calculate the hyperboloid coordinates
      const positions = calculateHyperboloidPositions(
        center,
        baseRadiusInt,
        heightInt,
        waistRadiusInt / baseRadiusInt,
        hollow,
        axis
      );

      // Execute optimized build (limit check + optimized placement)
      return await this.runOptimizedBuild(
        positions,
        blockId,
        BUILD_LIMITS.HYPERBOLOID,
        {
          type: "hyperboloid",
          center: center,
          baseRadius: baseRadiusInt,
          waistRadius: waistRadiusInt,
          height: heightInt,
          material: blockId,
          hollow: hollow,
          axis: axis,
          apiUsed: "Socket-BE",
        }
      );
    } catch (error) {
      return this.createErrorResponse(
        `Error building hyperboloid: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }
}
