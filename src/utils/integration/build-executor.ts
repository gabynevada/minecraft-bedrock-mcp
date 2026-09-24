/**
 * Build execution integration
 * Block placement execution combining coordinate optimization and rotation
 */

import type { World } from "../../types/minecraft.js";
import {
  optimizeBlocks,
  getOptimizationStats,
  Position,
} from "../block-optimizer.js";
import {
  applyDirectionalTransform,
  DirectionalParams,
} from "./rotation-transformer.js";
import {
  withLoadedRegion,
  boundsOfRectangles,
  isBenignZeroFill,
} from "./ensure-loaded.js";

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

    // Optimize block placement
    const optimization = optimizeBlocks(finalPositions);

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
    };

    // Perform the writes while a temporary ticking area keeps the target
    // region loaded — otherwise builds away from any player silently fail
    // (confirmed by the Track 2 experiment). Best-effort: if the ticking
    // area can't be added, the writes still run.
    //
    // Counters are local to each invocation: withLoadedRegion may call this
    // more than once (backoff retry while sky chunks are still generating),
    // and fillBlocks is idempotent, so each attempt is a clean re-measure
    // rather than an accumulation that would double-count on retry.
    const writeAll = async (): Promise<WriteOutcome> => {
      let placed = 0;
      let rectanglesDone = 0;
      let countEstimated = false;
      for (const rect of optimization.rectangles) {
        const rectVolume =
          (Math.abs(rect.to.x - rect.from.x) + 1) *
          (Math.abs(rect.to.y - rect.from.y) + 1) *
          (Math.abs(rect.to.z - rect.from.z) + 1);
        try {
          // Use setBlock for the 1x1x1 case
          if (
            rect.from.x === rect.to.x &&
            rect.from.y === rect.to.y &&
            rect.from.z === rect.to.z
          ) {
            await world.setBlock(rect.from, blockId);
            placed += 1;
          } else {
            const filled = await world.fillBlocks(rect.from, rect.to, blockId);
            if (typeof filled === "number") {
              placed += filled;
            } else {
              // Server did not echo a fill count; fall back to the requested
              // volume and flag the total as estimated rather than confirmed.
              placed += rectVolume;
              countEstimated = true;
            }
          }
          rectanglesDone++;
        } catch (blockError) {
          // "0 blocks filled" = every target block was already correct.
          // That is a successful no-op, not a failure — count 0, keep going.
          if (isBenignZeroFill(blockError)) {
            rectanglesDone++;
            continue;
          }
          const errorMsg =
            blockError instanceof Error
              ? blockError.message
              : String(blockError);
          const errorStack =
            blockError instanceof Error ? blockError.stack : "N/A";
          console.error(`[build-executor] Block placement error: ${errorMsg}`);
          console.error(`[build-executor] Error stack: ${errorStack}`);
          return {
            failure: { rect, errorMsg },
            placed,
            rectanglesDone,
            countEstimated,
          };
        }
      }
      return { failure: null, placed, rectanglesDone, countEstimated };
    };

    const requestedTotal = optimization.originalBlockCount;
    // A write is "complete" only when it neither failed nor came up short.
    // A short count (no throw) means fillBlocks ran with
    // ignoreChunkBoundErrors and part of the region's chunks were still
    // generating — retry with backoff while the ticking area stays held,
    // mirroring why the `/fill` command path (force-loads chunks) works.
    const isComplete = (o: WriteOutcome): boolean =>
      o.failure === null && o.placed >= requestedTotal;

    const bounds = boundsOfRectangles(optimization.rectangles);
    const outcome: WriteOutcome = bounds
      ? await withLoadedRegion(world, bounds, writeAll, 800, isComplete)
      : await writeAll();

    const failure = outcome.failure;
    const actualBlocksPlaced = outcome.placed;
    const placedRectangles = outcome.rectanglesDone;
    const countEstimated = outcome.countEstimated;

    if (failure) {
      const { rect, errorMsg } = failure;
      return {
        success: false,
        message: `Failed to place blocks at position {x:${rect.from.x}, y:${rect.from.y}, z:${rect.from.z}} to {x:${rect.to.x}, y:${rect.to.y}, z:${rect.to.z}}. Error: ${errorMsg}. Placed ${actualBlocksPlaced} of ${optimization.originalBlockCount} requested blocks (${placedRectangles}/${optimization.rectangles.length} fill operations) before failure.`,
        data: {
          blocksPlaced: actualBlocksPlaced,
          requestedBlocks: optimization.originalBlockCount,
          blocksMissing: optimization.originalBlockCount - actualBlocksPlaced,
          fillOperationsCompleted: placedRectangles,
          fillOperationsTotal: optimization.rectangles.length,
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
