import { agentContext } from "../../agent/context.js";
import type { World } from "../../types/minecraft.js";
import {
  BLOCK_WRITE_BATCH_LIMIT,
  type BlockWriteOperation,
  type BlockWriteReceipt,
} from "../../types/block-writes.js";
import {
  isBenignZeroFill,
  withLoadedRegion,
  type RegionBounds,
} from "./ensure-loaded.js";
import {
  RegionNotLoadedError,
  UncertainBlockWriteError,
} from "./write-errors.js";
import { PackTaskError } from "../../transport/pack-errors.js";

// Bound ordinary batches by work as well as operation count. A single larger
// fill keeps its existing semantics and travels alone.
const BATCH_VOLUME_LIMIT = 32768;

export function writeVolume(operation: BlockWriteOperation): number {
  return (
    (Math.abs(operation.to.x - operation.from.x) + 1) *
    (Math.abs(operation.to.y - operation.from.y) + 1) *
    (Math.abs(operation.to.z - operation.from.z) + 1)
  );
}

/** A single bounded batch can check readiness in the same pack task.
 * After any write we must return its receipts, even for partial placement. */
export async function withWriteRegion<T>(
  world: World,
  bounds: RegionBounds | null,
  operations: readonly BlockWriteOperation[],
  run: (requireLoaded?: boolean) => Promise<T>,
  isComplete?: (value: T) => boolean
): Promise<T> {
  if (!bounds) return run();
  if (
    world.supportsGuardedWrites &&
    world.writeBlocks &&
    operations.length <= BLOCK_WRITE_BATCH_LIMIT &&
    operations.reduce((sum, op) => sum + writeVolume(op), 0) <=
      BATCH_VOLUME_LIMIT
  ) {
    try {
      return await run(true);
    } catch (error) {
      if (!(error instanceof RegionNotLoadedError)) throw error;
    }
  }
  return withLoadedRegion(world, bounds, () => run(), 800, isComplete);
}

async function writeIndividually(
  world: World,
  operations: BlockWriteOperation[],
  stopOnError: boolean,
  assertActive?: () => void
): Promise<BlockWriteReceipt[]> {
  const receipts: BlockWriteReceipt[] = [];
  for (const operation of operations) {
    try {
      assertActive?.();
      const options = operation.states
        ? { states: operation.states }
        : undefined;
      if (writeVolume(operation) === 1) {
        await world.setBlock(operation.from, operation.blockId, options);
        receipts.push({ success: true, placed: 1 });
      } else {
        const placed = await world.fillBlocks(
          operation.from,
          operation.to,
          operation.blockId,
          options
        );
        receipts.push({ success: true, placed });
      }
    } catch (error) {
      if (
        error instanceof UncertainBlockWriteError ||
        (error instanceof PackTaskError && error.outcome === "unknown")
      ) {
        throw new UncertainBlockWriteError(error.message, [
          ...receipts,
          ...(error instanceof UncertainBlockWriteError
            ? error.acknowledgedReceipts
            : []),
        ]);
      }
      if (isBenignZeroFill(error)) {
        receipts.push({ success: true, placed: 0 });
        continue;
      }
      receipts.push({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
      if (stopOnError) break;
    }
  }
  return receipts;
}

/**
 * Send bounded batches serially, preserving support/state ordering. Only
 * acknowledged operations reach onReceipt; transport failures never invent
 * counts or trigger replay. A dispatched batch is drained before cancellation
 * propagates so its caller can safely release the region's ticking area.
 */
export async function writeBlockBatches(
  world: World,
  operations: readonly BlockWriteOperation[],
  onReceipt: (receipt: BlockWriteReceipt, index: number) => void,
  stopOnError = true,
  assertActive?: () => void,
  requireLoaded = false
): Promise<void> {
  const context = agentContext.getStore();
  const check = () => {
    context?.signal?.throwIfAborted();
    assertActive?.();
  };
  for (let start = 0; start < operations.length;) {
    check();
    let end = start;
    let volume = 0;
    while (end < operations.length && end - start < BLOCK_WRITE_BATCH_LIMIT) {
      const nextVolume = writeVolume(operations[end]!);
      if (end > start && volume + nextVolume > BATCH_VOLUME_LIMIT) break;
      volume += nextVolume;
      end++;
    }
    const batch = operations.slice(start, end);
    const send = () =>
      world.writeBlocks
        ? world.writeBlocks(batch, {
            stopOnError,
            ...(requireLoaded ? { requireLoaded: true } : {}),
          })
        : writeIndividually(world, batch, stopOnError, assertActive);
    let receipts: BlockWriteReceipt[];
    try {
      receipts = context
        ? await agentContext.run({ ...context, signal: undefined }, send)
        : await send();
    } catch (error) {
      if (requireLoaded && start === 0 && error instanceof RegionNotLoadedError)
        throw error;
      if (error instanceof UncertainBlockWriteError) {
        const prefix = error.acknowledgedReceipts;
        if (
          prefix.length >= batch.length ||
          (stopOnError && prefix.some((receipt) => !receipt.success))
        ) {
          throw new UncertainBlockWriteError(
            "Invalid acknowledged block write prefix; additional blocks may have been placed"
          );
        }
        for (let i = 0; i < prefix.length; i++) {
          onReceipt(prefix[i]!, start + i);
        }
      }
      throw new UncertainBlockWriteError(
        `Block write batch was not acknowledged; additional blocks may have been placed. ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const firstFailure = receipts.findIndex((receipt) => !receipt.success);
    if (
      receipts.length === 0 ||
      receipts.length > batch.length ||
      (stopOnError &&
        firstFailure >= 0 &&
        firstFailure !== receipts.length - 1) ||
      (receipts.length < batch.length && (!stopOnError || firstFailure < 0))
    ) {
      throw new UncertainBlockWriteError(
        "Incomplete or out-of-order block write receipts; additional blocks may have been placed"
      );
    }
    for (let i = 0; i < receipts.length; i++) {
      onReceipt(receipts[i]!, start + i);
    }
    check();
    if (stopOnError && firstFailure >= 0) return;
    start = end;
  }
}
