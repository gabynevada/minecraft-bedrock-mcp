import { BaseTool } from "../../base/tool.js";
import { ToolCallResult, InputSchema } from "../../../types.js";

/**
 * Structure transformation and duplication tool
 *
 * @description
 * Copies, rotates, mirrors, or scales the structure in the given region.
 * Ideal for structure transformation operations such as duplicating buildings,
 * mirror copies, and resizing, supporting various geometric transformations
 * (copy, rotate, mirror, scale).
 *
 * @extends BaseTool
 *
 * @example
 * ```typescript
 * const tool = new BuildTransformTool();
 *
 * // Copy a house
 * await tool.execute({
 *   sourceCorner1X: 0, sourceCorner1Y: 64, sourceCorner1Z: 0,
 *   sourceCorner2X: 10, sourceCorner2Y: 70, sourceCorner2Z: 10,
 *   targetX: 20, targetY: 64, targetZ: 0,
 *   transformation: "copy"
 * });
 *
 * // Copy a tower mirrored along the X axis
 * await tool.execute({
 *   sourceCorner1X: 0, sourceCorner1Y: 64, sourceCorner1Z: 0,
 *   sourceCorner2X: 5, sourceCorner2Y: 80, sourceCorner2Z: 5,
 *   targetX: 10, targetY: 64, targetZ: 0,
 *   transformation: "mirror_x",
 *   material: "cobblestone"
 * });
 * ```
 *
 * @since 1.0.0
 * @author mcbk-mcp contributors
 */
export class BuildTransformTool extends BaseTool {
  readonly name = "build_transform";
  readonly description =
    "Transform structures by copying, rotating, mirroring, or scaling. Perfect for duplicating buildings, creating mirror images, or making scaled versions. Popular options: copy=duplicate, mirror_x=flip horizontally, scale_up=make 2x bigger";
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
      targetX: {
        type: "number",
        description: "Target location X coordinate",
      },
      targetY: {
        type: "number",
        description: "Target location Y coordinate",
      },
      targetZ: {
        type: "number",
        description: "Target location Z coordinate",
      },
      transformation: {
        type: "string",
        description:
          "Transformation type: copy=exact duplicate, rotate_90/180/270=turn horizontally, mirror_x=flip east-west, mirror_y=flip up-down, mirror_z=flip north-south, scale_up=double size, scale_down=half size",
        enum: [
          "copy",
          "rotate_90",
          "rotate_180",
          "rotate_270",
          "mirror_x",
          "mirror_y",
          "mirror_z",
          "scale_up",
          "scale_down",
        ],
      },
      material: {
        type: "string",
        description:
          "Block type for the transformed structure (leave empty to copy original blocks, or specify material like stone, wood, etc.)",
        default: "",
      },
    },
    required: [
      "sourceCorner1X",
      "sourceCorner1Y",
      "sourceCorner1Z",
      "sourceCorner2X",
      "sourceCorner2Y",
      "sourceCorner2Z",
      "targetX",
      "targetY",
      "targetZ",
      "transformation",
    ],
  };

  /**
   * Transforms a coordinate according to the specified transformation
   */
  private transformCoordinate(
    x: number,
    y: number,
    z: number,
    transformation: string,
    sourceWidth: number,
    sourceHeight: number,
    sourceDepth: number
  ): { x: number; y: number; z: number } {
    switch (transformation) {
      case "copy":
        return { x, y, z };

      case "rotate_90":
        // Rotate 90 degrees around the Y axis (X,Z plane)
        return { x: -z, y, z: x };

      case "rotate_180":
        // Rotate 180 degrees around the Y axis
        return { x: -x, y, z: -z };

      case "rotate_270":
        // Rotate 270 degrees around the Y axis
        return { x: z, y, z: -x };

      case "mirror_x":
        // Mirror across the X axis
        return { x: sourceWidth - 1 - x, y, z };

      case "mirror_y":
        // Mirror across the Y axis
        return { x, y: sourceHeight - 1 - y, z };

      case "mirror_z":
        // Mirror across the Z axis
        return { x, y, z: sourceDepth - 1 - z };

      case "scale_up":
        // Scale up by 2x
        return { x: x * 2, y: y * 2, z: z * 2 };

      case "scale_down":
        // Scale down by 1/2
        return {
          x: Math.floor(x / 2),
          y: Math.floor(y / 2),
          z: Math.floor(z / 2),
        };

      default:
        return { x, y, z };
    }
  }

  /**
   * Transforms and duplicates a structure
   *
   * @param args - Transformation parameters
   * @param args.sourceCorner1X - X coordinate of source region corner 1
   * @param args.sourceCorner1Y - Y coordinate of source region corner 1
   * @param args.sourceCorner1Z - Z coordinate of source region corner 1
   * @param args.sourceCorner2X - X coordinate of source region corner 2
   * @param args.sourceCorner2Y - Y coordinate of source region corner 2
   * @param args.sourceCorner2Z - Z coordinate of source region corner 2
   * @param args.targetX - X coordinate of the target location
   * @param args.targetY - Y coordinate of the target location
   * @param args.targetZ - Z coordinate of the target location
   * @param args.transformation - Transformation type (copy, rotate_90/180/270, mirror_x/y/z, scale_up/down)
   * @param args.material - Block material to use for the transformed structure (copies the original blocks if empty)
   * @returns Transformation execution result
   *
   * @throws When the transformation type is an invalid value
   * @throws When coordinates exceed the valid range
   * @throws When the transformed structure is too large (over 10000 blocks)
   * @throws When there are no blocks to place after transformation
   * @throws When no material is specified for anything other than a simple copy
   *
   * @example
   * ```typescript
   * // Copy a building scaled up
   * const result = await tool.execute({
   *   sourceCorner1X: 0, sourceCorner1Y: 64, sourceCorner1Z: 0,
   *   sourceCorner2X: 5, sourceCorner2Y: 70, sourceCorner2Z: 5,
   *   targetX: 20, targetY: 64, targetZ: 20,
   *   transformation: "scale_up",
   *   material: "stone_bricks"
   * });
   *
   * if (result.success) {
   *   console.log(`Transformation complete: ${result.data.blocksPlaced} blocks placed`);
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
    targetX: number;
    targetY: number;
    targetZ: number;
    transformation: string;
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
        targetX,
        targetY,
        targetZ,
        transformation,
        material = "",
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

      const target = {
        x: this.normalizeCoordinate(targetX),
        y: this.normalizeCoordinate(targetY),
        z: this.normalizeCoordinate(targetZ),
      };

      // Validate parameters
      const validTransformations = [
        "copy",
        "rotate_90",
        "rotate_180",
        "rotate_270",
        "mirror_x",
        "mirror_y",
        "mirror_z",
        "scale_up",
        "scale_down",
      ];
      if (!validTransformations.includes(transformation)) {
        return this.createErrorResponse("Invalid transformation type");
      }

      // Calculate the bounds of the source region
      const minX = Math.min(source1.x, source2.x);
      const maxX = Math.max(source1.x, source2.x);
      const minY = Math.min(source1.y, source2.y);
      const maxY = Math.max(source1.y, source2.y);
      const minZ = Math.min(source1.z, source2.z);
      const maxZ = Math.max(source1.z, source2.z);

      const sourceWidth = maxX - minX + 1;
      const sourceHeight = maxY - minY + 1;
      const sourceDepth = maxZ - minZ + 1;

      // Validate coordinates
      if (
        !this.validateCoordinates(minX, minY, minZ) ||
        !this.validateCoordinates(maxX, maxY, maxZ) ||
        !this.validateCoordinates(target.x, target.y, target.z)
      ) {
        return this.createErrorResponse(
          "Coordinates extend beyond valid range"
        );
      }

      // Pre-check the block count
      let totalBlocks = sourceWidth * sourceHeight * sourceDepth;
      if (transformation === "scale_up") {
        totalBlocks *= 8; // 8x the block count because the scale doubles
      }

      if (totalBlocks > 10000) {
        return this.createErrorResponse(
          "Structure too large after transformation (maximum 10000 blocks)"
        );
      }

      const commands: string[] = [];
      let blocksPlaced = 0;
      const placedPositions = new Set<string>();

      // When a material is specified
      if (material && material.trim() !== "") {
        const blockId = this.normalizeBlockId(material);

        // Transform and place each coordinate of the source region
        for (let x = 0; x < sourceWidth; x++) {
          for (let y = 0; y < sourceHeight; y++) {
            for (let z = 0; z < sourceDepth; z++) {
              // Transform the coordinate
              const transformed = this.transformCoordinate(
                x,
                y,
                z,
                transformation,
                sourceWidth,
                sourceHeight,
                sourceDepth
              );

              // Place it at the target position
              const finalX = target.x + transformed.x;
              const finalY = target.y + transformed.y;
              const finalZ = target.z + transformed.z;

              // Check whether the coordinate is within the valid range
              if (this.validateCoordinates(finalX, finalY, finalZ)) {
                const positionKey = `${finalX},${finalY},${finalZ}`;

                if (!placedPositions.has(positionKey)) {
                  placedPositions.add(positionKey);
                  commands.push(
                    `setblock ${finalX} ${finalY} ${finalZ} ${blockId}`
                  );
                  blocksPlaced++;
                }
              }
            }
          }
        }
      } else {
        // When no material is specified, use the clone command (for Minecraft Bedrock Edition)
        if (transformation === "copy") {
          // For a simple copy
          commands.push(
            `clone ${minX} ${minY} ${minZ} ${maxX} ${maxY} ${maxZ} ${target.x} ${target.y} ${target.z}`
          );
          blocksPlaced = totalBlocks;
        } else {
          return this.createErrorResponse(
            "Material must be specified for transformations other than simple copy"
          );
        }
      }

      if (commands.length === 0) {
        return this.createErrorResponse(
          "No valid blocks to place after transformation"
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

              if (actualBlocksPlaced > 5000) {
                return this.createErrorResponse(
                  "Too many blocks to place (maximum 5000)"
                );
              }
            }
          } else if (command.startsWith("clone ")) {
            // The clone command is not supported by the Socket-BE API, so run it as a command
            await this.executeCommand(command);
            actualBlocksPlaced = blocksPlaced; // Use the estimated value
          }
        }

        const materialInfo =
          material && material.trim() !== ""
            ? ` with ${this.normalizeBlockId(material)}`
            : "";
        return this.createSuccessResponse(
          `Structure transformed using ${transformation}${materialInfo}. Processed ${totalBlocks} original blocks, placed ${actualBlocksPlaced} blocks at target (${target.x},${target.y},${target.z}).`,
          {
            type: "transformation",
            sourceRegion: {
              corner1: source1,
              corner2: source2,
              dimensions: {
                width: sourceWidth,
                height: sourceHeight,
                depth: sourceDepth,
              },
            },
            target: target,
            transformation: transformation,
            material: material ? this.normalizeBlockId(material) : null,
            originalBlocks: totalBlocks,
            blocksPlaced: actualBlocksPlaced,
            apiUsed: "Socket-BE + Command",
          }
        );
      } catch (buildError) {
        return this.createErrorResponse(
          `Building error: ${buildError instanceof Error ? buildError.message : String(buildError)}`
        );
      }
    } catch (error) {
      return this.createErrorResponse(
        `Error transforming structure: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
