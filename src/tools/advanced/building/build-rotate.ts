import { BaseTool } from "../../base/tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";
import { rotatePoint3D } from "../../../utils/math/rotation-algorithms.js";
import { BUILD_LIMITS } from "../../../utils/constants/build-limits.js";

/**
 * Structure rotation tool
 *
 * @description
 * Rotates and copies the structure in the given region around a rotation axis.
 * Ideal for rotated copies of buildings, creating symmetrical structures, and
 * building decorative rotation patterns, using Rodrigues' rotation formula for
 * accurate 3D rotation.
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildRotateTool();
 *
 * // Copy a house rotated 90 degrees around the Y axis
 * await tool.execute({
 *   sourceCorner1X: 0, sourceCorner1Y: 64, sourceCorner1Z: 0,
 *   sourceCorner2X: 10, sourceCorner2Y: 70, sourceCorner2Z: 10,
 *   originX: 5, originY: 67, originZ: 5,
 *   axis: "y", angle: 90,
 *   material: "oak_planks"
 * });
 *
 * // Copy a pillar tilted 45 degrees around the X axis
 * await tool.execute({
 *   sourceCorner1X: 20, sourceCorner1Y: 64, sourceCorner1Z: 0,
 *   sourceCorner2X: 22, sourceCorner2Y: 80, sourceCorner2Z: 2,
 *   originX: 21, originY: 64, originZ: 1,
 *   axis: "x", angle: 45,
 *   material: "stone"
 * });
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export class BuildRotateTool extends BaseTool {
  readonly name = "build_rotate";
  readonly description =
    "Rotate and copy a structure around a pivot point. Perfect for creating rotated copies of buildings, making symmetrical structures, or spinning decorations. Example: rotate a house 90° around its center to create multiple orientations";
  readonly inputSchema: InputSchema = {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Build action to perform",
        enum: ["build"],
        default: "build",
      },
      sourceCorner1X: {
        type: "number",
        description: "Source region corner 1 X coordinate",
      },
      sourceCorner1Y: {
        type: "number",
        description: "Source region corner 1 Y coordinate",
      },
      sourceCorner1Z: {
        type: "number",
        description: "Source region corner 1 Z coordinate",
      },
      sourceCorner2X: {
        type: "number",
        description: "Source region corner 2 X coordinate",
      },
      sourceCorner2Y: {
        type: "number",
        description: "Source region corner 2 Y coordinate",
      },
      sourceCorner2Z: {
        type: "number",
        description: "Source region corner 2 Z coordinate",
      },
      originX: {
        type: "number",
        description: "Center of rotation X coordinate",
      },
      originY: {
        type: "number",
        description: "Center of rotation Y coordinate",
      },
      originZ: {
        type: "number",
        description: "Center of rotation Z coordinate",
      },
      axis: {
        type: "string",
        description:
          "Rotation axis: y=spin horizontally (most common), x=tip forward/backward, z=roll left/right",
        enum: ["x", "y", "z"],
      },
      angle: {
        type: "number",
        description:
          "Rotation angle in degrees. Common angles: 90=quarter turn, 180=half turn, 270=three-quarter turn, 45=diagonal",
        minimum: 0,
        maximum: 360,
      },
      material: {
        type: "string",
        description:
          "Block type to build the rotated copy with (e.g. same as original, or different material for contrast)",
        default: "minecraft:stone",
      },
    },
    required: [
      "sourceCorner1X",
      "sourceCorner1Y",
      "sourceCorner1Z",
      "sourceCorner2X",
      "sourceCorner2Y",
      "sourceCorner2Z",
      "originX",
      "originY",
      "originZ",
      "axis",
      "angle",
    ],
  };

  // Rotation calculations use the shared library (math/rotation-algorithms.ts)

  /**
   * Rotates and copies a structure
   *
   * @param args - Rotation parameters
   * @param args.sourceCorner1X - X coordinate of source region corner 1
   * @param args.sourceCorner1Y - Y coordinate of source region corner 1
   * @param args.sourceCorner1Z - Z coordinate of source region corner 1
   * @param args.sourceCorner2X - X coordinate of source region corner 2
   * @param args.sourceCorner2Y - Y coordinate of source region corner 2
   * @param args.sourceCorner2Z - Z coordinate of source region corner 2
   * @param args.originX - X coordinate of the rotation center (center point of the rotation axis)
   * @param args.originY - Y coordinate of the rotation center (center point of the rotation axis)
   * @param args.originZ - Z coordinate of the rotation center (center point of the rotation axis)
   * @param args.axis - Rotation axis ("x": forward/backward tilt, "y": horizontal rotation, "z": left/right roll)
   * @param args.angle - Rotation angle (in degrees, range 0-360)
   * @param args.material - Block material to use for the rotated copy (default: "minecraft:stone")
   * @returns Rotation execution result
   *
   * @throws When the axis is an invalid value (not x, y, or z)
   * @throws When the angle is out of range (outside 0-360)
   * @throws When coordinates exceed the valid range
   * @throws When the source region is too large (over 5000 blocks)
   * @throws When there are no blocks to place after rotation
   *
   * @example
   * ```typescript
   * // Copy a tower in 4 directions around its center
   * const angles = [90, 180, 270];
   * for (const angle of angles) {
   *   const result = await tool.execute({
   *     sourceCorner1X: 0, sourceCorner1Y: 64, sourceCorner1Z: 0,
   *     sourceCorner2X: 5, sourceCorner2Y: 80, sourceCorner2Z: 5,
   *     originX: 2, originY: 72, originZ: 2,
   *     axis: "y", angle: angle,
   *     material: "cobblestone"
   *   });
   * }
   * ```
   */
  async execute(args: {
    action?: string;
    sourceCorner1X: number;
    sourceCorner1Y: number;
    sourceCorner1Z: number;
    sourceCorner2X: number;
    sourceCorner2Y: number;
    sourceCorner2Z: number;
    originX: number;
    originY: number;
    originZ: number;
    axis: string;
    angle: number;
    material?: string;
  }): Promise<ToolCallResult> {
    try {
      // Verify the Socket-BE API connection
      if (!this.world) {
        return {
          success: false,
          message: "World not available. Ensure Minecraft is connected.",
        };
      }

      const {
        action = "build",
        sourceCorner1X,
        sourceCorner1Y,
        sourceCorner1Z,
        sourceCorner2X,
        sourceCorner2Y,
        sourceCorner2Z,
        originX,
        originY,
        originZ,
        axis,
        angle,
        material = "minecraft:stone",
      } = args;

      // Support the action parameter (currently only 'build')
      if (action !== "build") {
        return this.createErrorResponse(
          `Unknown action: ${action}. Only 'build' is supported.`
        );
      }

      // Convert coordinates to integers
      const source1 = {
        x: this.normalizeCoordinate(sourceCorner1X),
        y: this.normalizeCoordinate(sourceCorner1Y),
        z: this.normalizeCoordinate(sourceCorner1Z),
      };

      const source2 = {
        x: this.normalizeCoordinate(sourceCorner2X),
        y: this.normalizeCoordinate(sourceCorner2Y),
        z: this.normalizeCoordinate(sourceCorner2Z),
      };

      const origin = {
        x: this.normalizeCoordinate(originX),
        y: this.normalizeCoordinate(originY),
        z: this.normalizeCoordinate(originZ),
      };

      // Validate parameters
      if (!["x", "y", "z"].includes(axis)) {
        return this.createErrorResponse("Axis must be x, y, or z");
      }

      if (angle < 0 || angle > 360) {
        return this.createErrorResponse(
          "Angle must be between 0 and 360 degrees"
        );
      }

      // Calculate the bounds of the source region
      const minX = Math.min(source1.x, source2.x);
      const maxX = Math.max(source1.x, source2.x);
      const minY = Math.min(source1.y, source2.y);
      const maxY = Math.max(source1.y, source2.y);
      const minZ = Math.min(source1.z, source2.z);
      const maxZ = Math.max(source1.z, source2.z);

      // Validate coordinates
      if (
        !this.validateCoordinates(minX, minY, minZ) ||
        !this.validateCoordinates(maxX, maxY, maxZ) ||
        !this.validateCoordinates(origin.x, origin.y, origin.z)
      ) {
        return this.createErrorResponse(
          "Coordinates extend beyond valid range"
        );
      }

      // Pre-check the block count
      const totalBlocks =
        (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
      if (totalBlocks > 5000) {
        return this.createErrorResponse(
          "Source region too large (maximum 5000 blocks)"
        );
      }

      // Normalize the block ID
      const blockId = this.normalizeBlockId(material);

      const commands: string[] = [];
      const placedPositions = new Set<string>();

      // Rotate and place each coordinate of the source region
      for (let x = minX; x <= maxX; x++) {
        for (let y = minY; y <= maxY; y++) {
          for (let z = minZ; z <= maxZ; z++) {
            // Rotate the coordinate (using the shared library)
            const rotated = rotatePoint3D(
              { x, y, z },
              origin,
              axis as "x" | "y" | "z",
              angle
            );

            // Check whether the rotated coordinate is within the valid range
            if (this.validateCoordinates(rotated.x, rotated.y, rotated.z)) {
              const positionKey = `${rotated.x},${rotated.y},${rotated.z}`;

              // Avoid duplicate coordinates
              if (!placedPositions.has(positionKey)) {
                placedPositions.add(positionKey);
                commands.push(
                  `setblock ${rotated.x} ${rotated.y} ${rotated.z} ${blockId}`
                );
              }
            }
          }
        }
      }

      if (commands.length === 0) {
        return this.createErrorResponse(
          "No valid blocks to place after rotation"
        );
      }

      try {
        // Implementation using the Socket-BE API
        let actualBlocksPlaced = 0;

        // Convert the command array into Socket-BE API calls
        for (const command of commands) {
          if (command.startsWith("setblock ")) {
            const parts = command.split(" ");
            const xRaw = parts[1];
            const yRaw = parts[2];
            const zRaw = parts[3];
            const block = parts[4];
            if (
              xRaw !== undefined &&
              yRaw !== undefined &&
              zRaw !== undefined &&
              block !== undefined
            ) {
              const x = parseInt(xRaw);
              const y = parseInt(yRaw);
              const z = parseInt(zRaw);

              await this.world.setBlock({ x, y, z }, block);
              actualBlocksPlaced++;

              if (actualBlocksPlaced > BUILD_LIMITS.ROTATE) {
                return this.createErrorResponse(
                  `Too many blocks to place (maximum ${BUILD_LIMITS.ROTATE.toLocaleString()})`
                );
              }
            }
          }
        }

        return this.createSuccessResponse(
          `Rotated structure built with ${blockId}. Rotated ${totalBlocks} blocks by ${angle}° around ${axis}-axis at origin (${origin.x},${origin.y},${origin.z}). Placed ${actualBlocksPlaced} blocks.`,
          {
            type: "rotation",
            sourceRegion: {
              corner1: source1,
              corner2: source2,
            },
            origin: origin,
            axis: axis,
            angle: angle,
            material: blockId,
            originalBlocks: totalBlocks,
            blocksPlaced: actualBlocksPlaced,
            apiUsed: "Socket-BE",
          }
        );
      } catch (buildError) {
        return this.createErrorResponse(
          `Building error: ${buildError instanceof Error ? buildError.message : String(buildError)}`
        );
      }
    } catch (error) {
      return this.createErrorResponse(
        `Error building rotated structure: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
