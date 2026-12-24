/**
 * Build execution integration
 * Block placement execution combining coordinate optimization and rotation
 */

import type { World } from "../../types/minecraft.js";
import {
  optimizeBlocks,
  type OptimizationResult,
  getOptimizationStats,
  Position,
} from "../block-optimizer.js";
import {
  applyDirectionalTransform,
  DirectionalParams,
} from "./rotation-transformer.js";
import { boundsOfRectangles } from "./ensure-loaded.js";
import {
  withWriteRegion,
  writeBlockBatches,
  writeVolume,
} from "./bulk-writes.js";
import {
  RegionNotLoadedError,
  UncertainBlockWriteError,
} from "./write-errors.js";

export interface OptimizedBuildResult {
  success: boolean;
  message: string;
  data?: {
    blocksPlaced?: number;
    requestedBlocks?: number;
    blocksMissing?: number;
    countEstimated?: boolean;
    fullyPlaced?: boolean;
    optimization?: {
      fillOperations: number;
      compressionRatio: number;
      stats: string;
    };
    [key: string]: unknown;
  };
}

/**
 * Common function that optimally places an array of coordinates using fillBlocks (rotation-aware)
 * @param world The Socket-BE API world instance
 * @param positions Array of coordinates to place
 * @param blockId Block ID
 * @param additionalData Additional data
 * @param directionalParams Rotation parameters
 * @returns Build execution result
 */
export async function executeBuildWithOptimization(
  world: World,
  positions: Position[],
  blockId: string,
  additionalData: Record<string, unknown> = {},
  directionalParams?: DirectionalParams
): Promise<OptimizedBuildResult> {
  try {
    console.error(
      `[build-executor] Starting with ${positions.length} positions, blockId: ${blockId}`
    );

    if (positions.length === 0) {
      console.error("[build-executor] No blocks to place");
      return {
        success: false,
        message: "No blocks to place",
      };
    }

    // Apply rotation if a direction is specified
    let finalPositions = positions;
    let transformInfo = "";

    if (directionalParams) {
      const result = applyDirectionalTransform(positions, directionalParams);
      finalPositions = result.positions;
      transformInfo = result.transformInfo;
    }

    return await executePlannedBuild(
      world,
      optimizeBlocks(finalPositions),
      blockId,
      additionalData,
      transformInfo
    );
  } catch (error) {
    return {
      success: false,
      message: `Building error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Shared placement and receipt handling for generated and preplanned shapes. */
export async function executePlannedBuild(
  world: World,
  optimization: OptimizationResult,
  blockId: string,
  additionalData: Record<string, unknown>,
  transformInfo = ""
): Promise<OptimizedBuildResult> {
  try {
    // Execute fillBlocks with the optimized cuboids.
    // Track the SERVER-CONFIRMED placed count, not the intended count.
    // world.fillBlocks() returns the real placed count from the pack (only
    // blocks that actually landed, since fillBlocks runs with
    // ignoreChunkBoundErrors); world.setBlock() returns void and throws on
    // failure (so a success means exactly 1 block).
    type WriteFailure = {
      rect: { from: Position; to: Position };
      errorMsg: string;
    };
    type WriteOutcome = {
      failure: WriteFailure | null;
      placed: number;
      rectanglesDone: number;
      countEstimated: boolean;
      placementUncertain: boolean;
    };

    // A single guarded batch probes readiness before placement. The leased
    // path can retry short writes while newly generated chunks settle.
    // Count each attempt independently to avoid double-counting retries.
    const operations = optimization.rectangles.map((rect) => ({
      ...rect,
      blockId,
    }));
    const writeAll = async (requireLoaded = false): Promise<WriteOutcome> => {
      let placed = 0;
      let rectanglesDone = 0;
      let countEstimated = false;
      let placementUncertain = false;
      let failure: WriteFailure | null = null;
      try {
        await writeBlockBatches(
          world,
          operations,
          (receipt, index) => {
            const operation = operations[index]!;
            if (!receipt.success) {
              failure = {
                rect: operation,
                errorMsg: receipt.error ?? "Block placement failed",
              };
              return;
            }
            if (typeof receipt.placed === "number") {
              placed += receipt.placed;
            } else {
              // Legacy adapters may omit counts; report the estimate explicitly.
              placed += writeVolume(operation);
              countEstimated = true;
            }
            rectanglesDone++;
          },
          true,
          undefined,
          requireLoaded
        );
      } catch (error) {
        if (error instanceof RegionNotLoadedError) throw error;
        // Losing the connection after the last receipt takes nothing back.
        if (rectanglesDone < operations.length) {
          // Counts from previously acknowledged batches stay valid. The first
          // unacknowledged rectangle marks where placement became uncertain.
          failure = {
            rect: operations[rectanglesDone]!,
            errorMsg: error instanceof Error ? error.message : String(error),
          };
          placementUncertain = error instanceof UncertainBlockWriteError;
        }
      }
      return {
        failure,
        placed,
        rectanglesDone,
        countEstimated,
        placementUncertain,
      };
    };

    const requestedTotal = optimization.originalBlockCount;
    // Retry only confirmed short/failed writes. An unacknowledged batch is a
    // terminal failure because replay could overwrite linked block states.
    // A short count (no throw) means fillBlocks ran with
    // ignoreChunkBoundErrors and part of the region's chunks were still
    // generating — retry with backoff while the ticking area stays held,
    // mirroring why the `/fill` command path (force-loads chunks) works.
    const isComplete = (o: WriteOutcome): boolean =>
      o.placementUncertain ||
      (o.failure === null && o.placed >= requestedTotal);

    const bounds = boundsOfRectangles(optimization.rectangles);
    let last: WriteOutcome | undefined;
    let outcome: WriteOutcome;
    try {
      outcome = await withWriteRegion(
        world,
        bounds,
        operations,
        async (requireLoaded) => (last = await writeAll(requireLoaded)),
        isComplete
      );
    } catch (error) {
      // Losing the connection also ends the wait for the region. It must not
      // hide what was placed, or that blocks may have been.
      if (!last || (last.placed === 0 && !last.placementUncertain)) throw error;
      outcome =
        last.failure || isComplete(last)
          ? last
          : {
              ...last,
              failure: {
                rect: {
                  from: { x: bounds!.minX, y: bounds!.minY, z: bounds!.minZ },
                  to: { x: bounds!.maxX, y: bounds!.maxY, z: bounds!.maxZ },
                },
                errorMsg:
                  error instanceof Error ? error.message : String(error),
              },
            };
    }

    const failure = outcome.failure;
    const actualBlocksPlaced = outcome.placed;
    const placedRectangles = outcome.rectanglesDone;
    const countEstimated = outcome.countEstimated;

    if (failure) {
      const { rect, errorMsg } = failure;
      return {
        success: false,
        ...(outcome.placementUncertain
          ? { outcome: "unknown" as const, retryable: false }
          : {}),
        message: `Failed to place blocks at position {x:${rect.from.x}, y:${rect.from.y}, z:${rect.from.z}} to {x:${rect.to.x}, y:${rect.to.y}, z:${rect.to.z}}. Error: ${errorMsg}. Placed ${actualBlocksPlaced} of ${optimization.originalBlockCount} requested blocks (${placedRectangles}/${optimization.rectangles.length} fill operations) before failure.`,
        data: {
          blocksPlaced: actualBlocksPlaced,
          requestedBlocks: optimization.originalBlockCount,
          blocksMissing: optimization.originalBlockCount - actualBlocksPlaced,
          fillOperationsCompleted: placedRectangles,
          fillOperationsTotal: optimization.rectangles.length,
          ...(outcome.placementUncertain ? { placementUncertain: true } : {}),
          ...additionalData,
        },
      };
    }

    const requestedBlocks = optimization.originalBlockCount;
    const blocksPlaced = actualBlocksPlaced;
    const blocksMissing = Math.max(0, requestedBlocks - blocksPlaced);
    const fullyPlaced = blocksPlaced >= requestedBlocks;

    let successMessage = `Structure built with ${blockId}${transformInfo}. Placed ${blocksPlaced}/${requestedBlocks} blocks with ${optimization.fillOperationCount} fillBlocks operations (${optimization.compressionRatio.toFixed(2)}x compression).`;
    if (countEstimated) {
      successMessage += ` NOTE: server did not return fill counts; placed total is estimated from requested volume.`;
    } else if (blocksMissing > 0) {
      successMessage += ` WARNING: ${blocksMissing} fewer blocks changed than requested — likely outside loaded chunks or build-height limits, or those blocks were already the target block.`;
    }

    return {
      success: true,
      message: successMessage,
      data: {
        blocksPlaced,
        requestedBlocks,
        blocksMissing,
        countEstimated,
        fullyPlaced,
        optimization: {
          fillOperations: optimization.fillOperationCount,
          compressionRatio: optimization.compressionRatio,
          stats: getOptimizationStats(optimization),
        },
        ...additionalData,
      },
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    const errorStack = error instanceof Error ? error.stack : "N/A";
    console.error(`[build-executor] Top-level error: ${errorMsg}`);
    console.error(`[build-executor] Error stack: ${errorStack}`);
    return {
      success: false,
      message: `Building error: ${errorMsg}`,
    };
  }
}
