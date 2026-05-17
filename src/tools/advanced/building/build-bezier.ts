import { BaseTool } from "../../base/tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";
import { executeBuildWithOptimization } from "../../../utils/integration/build-executor.js";
import {
  calculateBezierPositions,
  calculateAdaptiveSegments,
} from "../../../utils/geometry/bezier-calculator.js";
import { BUILD_LIMITS } from "../../../utils/constants/build-limits.js";
import { getErrorMessage } from "../../../utils/i18n/building-messages.js";

/**
 * Tool for building Bezier curve structures
 *
 * @description
 * Builds smooth, complex curved structures using variable-control-point Bezier curves.
 * Implemented based on the variable-control-point Bezier curves from makecode-minecraft-geometry-ext.
 * Depending on the number of control points, it can generate quadratic, cubic, or higher-degree Bezier curves.
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildBezierTool();
 *
 * // Cubic Bezier curve (2 control points)
 * await tool.execute({
 *   startX: 0, startY: 70, startZ: 0,
 *   endX: 60, endY: 70, endZ: 30,
 *   controlPoints: [
 *     { x: 20, y: 85, z: 10 },
 *     { x: 40, y: 60, z: 20 }
 *   ],
 *   material: "gold_block"
 * });
 *
 * // Quadratic Bezier curve (1 control point) - simple arch
 * await tool.execute({
 *   startX: 0, startY: 70, startZ: 0,
 *   endX: 30, endY: 70, endZ: 0,
 *   controlPoints: [{ x: 15, y: 90, z: 0 }],
 *   material: "stone_bricks"
 * });
 * ```
 *
 * @since 1.1.0
 * @author mcbk-mcp contributors
 */
export class BuildBezierTool extends BaseTool {
  readonly name = "build_bezier";
  readonly description =
    "Build BEZIER CURVE: smooth curved path, arch, bridge, decorative curve. Specify start point (startX,startY,startZ) + end point (endX,endY,endZ) + control points array. Control points define curve shape. 1 control point = quadratic curve (simple arch), 2+ control points = cubic/higher curves (complex shapes). Perfect for bridges, arches, decorative paths, roller coaster tracks.";

  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Build action to perform",
        enum: ["build"],
        default: "build",
      },
      startX: {
        type: "number",
        description: "Start point X coordinate (curve beginning)",
      },
      startY: {
        type: "number",
        description: "Start point Y coordinate (height of curve start)",
      },
      startZ: {
        type: "number",
        description: "Start point Z coordinate (curve beginning)",
      },
      endX: {
        type: "number",
        description: "End point X coordinate (curve end)",
      },
      endY: {
        type: "number",
        description: "End point Y coordinate (height of curve end)",
      },
      endZ: {
        type: "number",
        description: "End point Z coordinate (curve end)",
      },
      controlPoints: {
        type: "array",
        description:
          "Control points that define curve shape. Array of {x, y, z} objects. 1 point = quadratic curve, 2 points = cubic curve, 3+ points = higher degree curves. Minimum 1, maximum 10 control points.",
        items: {
          type: "object",
          description: "Control point with x, y, z coordinates",
          properties: {
            x: { type: "number", description: "Control point X coordinate" },
            y: { type: "number", description: "Control point Y coordinate" },
            z: { type: "number", description: "Control point Z coordinate" },
          },
          required: ["x", "y", "z"],
        },
      },
      material: {
        type: "string",
        description:
          "Block type to build with (e.g. stone, gold_block, quartz_block)",
        default: "minecraft:stone",
      },
      segments: {
        type: "number",
        description:
          "Number of segments (more = smoother curve). Auto-calculated if not specified. Range: 10-1000",
        minimum: 10,
        maximum: 1000,
      },
      adaptive: {
        type: "boolean",
        description:
          "Use adaptive segment calculation based on curve length (recommended for best results)",
        default: true,
      },
    },
    required: [
      "startX",
      "startY",
      "startZ",
      "endX",
      "endY",
      "endZ",
      "controlPoints",
    ],
  };

  /**
   * Builds a Bezier curve structure
   */
  async execute(args: {
    action?: string;
    startX: number;
    startY: number;
    startZ: number;
    endX: number;
    endY: number;
    endZ: number;
    controlPoints: Array<{ x: number; y: number; z: number }>;
    material?: string;
    segments?: number;
    adaptive?: boolean;
  }): Promise<ToolCallResult> {
    try {
      // Verify Socket-BE API connection
      if (!this.world) {
        return {
          success: false,
          message: getErrorMessage("WORLD_NOT_AVAILABLE"),
        };
      }

      const {
        action = "build",
        startX,
        startY,
        startZ,
        endX,
        endY,
        endZ,
        controlPoints,
        material = "minecraft:stone",
        segments,
        adaptive = true,
      } = args;

      // Support the action parameter (currently only 'build')
      if (action !== "build") {
        return this.createErrorResponse(
          getErrorMessage("UNKNOWN_ACTION", action)
        );
      }

      // Validate control points
      if (!controlPoints || controlPoints.length === 0) {
        return this.createErrorResponse(getErrorMessage("INVALID_POINTS"));
      }

      if (controlPoints.length > 10) {
        return this.createErrorResponse(
          getErrorMessage("TOO_MANY_CONTROL_POINTS", 10)
        );
      }

      // Convert coordinates to integers
      const start = {
        x: Math.floor(startX),
        y: Math.floor(startY),
        z: Math.floor(startZ),
      };

      const end = {
        x: Math.floor(endX),
        y: Math.floor(endY),
        z: Math.floor(endZ),
      };

      const roundedControlPoints = controlPoints.map((p) => ({
        x: Math.floor(p.x),
        y: Math.floor(p.y),
        z: Math.floor(p.z),
      }));

      // Normalize the block ID
      let blockId = material;
      if (!blockId.includes(":")) {
        blockId = `minecraft:${blockId}`;
      }

      try {
        // Determine the number of segments
        let finalSegments: number;
        if (segments !== undefined) {
          finalSegments = segments;
        } else if (adaptive) {
          // Adaptive segment calculation
          finalSegments = calculateAdaptiveSegments(
            start,
            end,
            roundedControlPoints
          );
        } else {
          // Default
          finalSegments = 50;
        }

        // Calculate the Bezier curve coordinates
        const positions = calculateBezierPositions(
          start,
          end,
          roundedControlPoints,
          finalSegments
        );

        // Check the block count limit
        if (positions.length > BUILD_LIMITS.LINE) {
          return {
            success: false,
            message: getErrorMessage(
              "TOO_MANY_BLOCKS",
              BUILD_LIMITS.LINE,
              positions.length
            ),
          };
        }

        // Execute optimized build
        const result = await executeBuildWithOptimization(
          this.world,
          positions,
          blockId,
          {
            type: "bezier",
            start: start,
            end: end,
            controlPoints: roundedControlPoints,
            material: blockId,
            segments: finalSegments,
            apiUsed: "Socket-BE",
          },
          {}
        );

        return result;
      } catch (buildError) {
        return {
          success: false,
          message: `Building error: ${buildError instanceof Error ? buildError.message : String(buildError)}`,
        };
      }
    } catch (error) {
      return {
        success: false,
        message: `Error building Bezier curve: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
