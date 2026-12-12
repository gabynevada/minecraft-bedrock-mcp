import { z } from "zod";
import { toolInputMetadata } from "../../schema-helpers.js";
import { BuildingTool } from "./building-tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";

import { planCube } from "../../../utils/geometry/cube-calculator.js";
import { executePlannedBuild } from "../../../utils/integration/build-executor.js";
import { applyDirectionalTransform } from "../../../utils/integration/rotation-transformer.js";

const inputFields = {
  action: z.enum(["build"]).describe("Build action to perform").optional(),
  x1: z
    .number()
    .describe("Starting X coordinate (east-west, can be negative like -50)"),
  y1: z
    .number()
    .min(-64)
    .lt(320)
    .describe(
      "Starting Y coordinate (height, usually 64-100 for ground level)"
    ),
  z1: z
    .number()
    .describe("Starting Z coordinate (north-south, can be negative like -100)"),
  x2: z.number().describe("Ending X coordinate (east-west, can be negative)"),
  y2: z
    .number()
    .min(-64)
    .lt(320)
    .describe(
      "Ending Y coordinate (height, can be higher than y1 for tall structures)"
    ),
  z2: z.number().describe("Ending Z coordinate (north-south, can be negative)"),
  material: z.string().describe("Block material to use").optional(),
  hollow: z
    .boolean()
    .describe("Create hollow cube (default: false)")
    .optional(),
  direction: z
    .enum(["+x", "+y", "+z", "-x", "-y", "-z", "custom"])
    .describe(
      "Orientation direction: +x, +y, +z, -x, -y, -z, or custom for advanced rotation"
    )
    .optional(),
};

const cubeInput = z.object(inputFields).strict();
type CubeInput = z.infer<typeof cubeInput>;
function corners(p: CubeInput) {
  return [
    { x: Math.floor(p.x1), y: Math.floor(p.y1), z: Math.floor(p.z1) },
    { x: Math.floor(p.x2), y: Math.floor(p.y2), z: Math.floor(p.z2) },
  ] as const;
}
function validCube(p: CubeInput) {
  const [a, b] = corners(p);
  if (
    ![a.x, a.y, a.z, b.x, b.y, b.z].every(Number.isSafeInteger) ||
    (Math.abs(b.x - a.x) + 1) *
      (Math.abs(b.y - a.y) + 1) *
      (Math.abs(b.z - a.z) + 1) >
      32768
  )
    return false;
  const rotated = applyDirectionalTransform([a, b], {
    direction: p.direction ?? "+y",
  });
  return rotated.positions.every(
    (point) =>
      point.y >= -64 &&
      point.y <= 319 &&
      Number.isSafeInteger(point.x) &&
      Number.isSafeInteger(point.z)
  );
}
const cubeError =
  "Cube must use safe coordinates, Y -64..319 and at most 32768 cells";
export const cubeParameters = cubeInput
  .omit({ action: true })
  .refine(validCube, cubeError);
const validatedCube = cubeInput.refine(validCube, cubeError);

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
  override readonly nativeInputSchema = validatedCube;
  readonly inputSchema: InputSchema = toolInputMetadata(inputFields);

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
      const parsed = validatedCube.safeParse(args);
      if (!parsed.success)
        return this.createErrorResponse(parsed.error.message);
      const {
        material = "minecraft:stone",
        hollow = false,
        direction = "+y",
      } = parsed.data;
      if (!this.world)
        return this.createErrorResponse(
          "World not available. Ensure Minecraft is connected."
        );
      const [from, to] = corners(parsed.data);
      const blockId = material.includes(":")
        ? material
        : `minecraft:${material}`;
      const metadata = {
        type: "cube",
        from,
        to,
        material: blockId,
        hollow,
        direction,
        apiUsed: "Socket-BE",
      };
      const params = { direction };
      // The transformer rounds the centroid to a block before applying
      // axis-aligned quarter turns. Opposite corners therefore describe
      // the same integer bounds as rotating every block, even for shells.
      const rotated = applyDirectionalTransform([from, to], params);
      return await executePlannedBuild(
        this.world,
        planCube(rotated.positions[0]!, rotated.positions[1]!, hollow),
        blockId,
        metadata,
        rotated.transformInfo
      );
    } catch (error) {
      return this.createErrorResponse(
        `Error building cube: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }
}
