import { BaseTool } from "../../base/tool.js";
import { ToolCallResult } from "../../../types.js";
import { executeBuildWithOptimization } from "../../../utils/integration/build-executor.js";
import { type Position } from "../../../utils/block-optimizer.js";
import { DirectionalParams } from "../../../utils/integration/rotation-transformer.js";

/**
 * Abstract base for shape-generating building tools.
 *
 * @description
 * The shape tools (sphere, cube, cylinder, ...) all share the same execution
 * envelope: confirm a world is connected, normalize the block id, reject
 * builds that exceed the per-shape block limit, then hand the computed
 * coordinates to {@link executeBuildWithOptimization}. This class factors that
 * envelope out so each tool only contains its own argument parsing, shape
 * validation, and coordinate calculation.
 *
 * Subclasses keep their bespoke `execute()` signature and call
 * {@link runOptimizedBuild} once the coordinates are ready.
 *
 * @abstract
 * @extends BaseTool
 */
export abstract class BuildingTool extends BaseTool {
  /**
   * Guards that a Minecraft world is connected.
   *
   * @returns An error {@link ToolCallResult} when no world is available, or
   * `null` when it is safe to proceed.
   */
  protected requireWorld(): ToolCallResult | null {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }
    return null;
  }

  /**
   * Whether a box that stands on an axis lies within the valid coordinates.
   *
   * @param center - Center of the first layer
   * @param axis - The axis along which the layers follow
   * @param from - Offset of the first layer along the axis
   * @param to - Offset of the last layer along the axis
   * @param reach - Largest distance from the axis
   */
  protected fitsAlongAxis(
    center: Position,
    axis: "x" | "y" | "z",
    from: number,
    to: number,
    reach: number
  ): boolean {
    return [
      [from, -reach],
      [to, reach],
    ].every(([along, across]) => {
      const at = (name: "x" | "y" | "z") =>
        center[name] + (name === axis ? along! : across!);
      return this.validateCoordinates(at("x"), at("y"), at("z"));
    });
  }

  /**
   * Runs the shared optimized-build pipeline: block-count limit check,
   * optimized placement (with optional rotation), and error wrapping.
   *
   * @param positions - The coordinates that make up the structure
   * @param blockId - The normalized block id to place
   * @param limit - The maximum allowed block count for this shape
   * @param metadata - Shape metadata forwarded to the build executor
   * @param directionalParams - Optional orientation/rotation parameters
   * @returns The build execution result
   */
  protected async runOptimizedBuild(
    positions: Position[],
    blockId: string,
    limit: number,
    metadata: Record<string, unknown>,
    directionalParams?: DirectionalParams
  ): Promise<ToolCallResult> {
    if (!this.world) {
      return {
        success: false,
        message: "World not available. Ensure Minecraft is connected.",
      };
    }

    if (positions.length > limit) {
      return {
        success: false,
        message: `Too many blocks to place (maximum ${limit.toLocaleString()})`,
      };
    }

    try {
      return await executeBuildWithOptimization(
        this.world,
        positions,
        blockId,
        metadata,
        directionalParams
      );
    } catch (buildError) {
      return this.createErrorResponse(
        `Building error: ${
          buildError instanceof Error ? buildError.message : String(buildError)
        }`,
        buildError
      );
    }
  }
}
