// Generated from src/types/block-writes.ts by scripts/sync-pack-sources.mjs. Do not edit.
import type { Point } from "./agent-protocol.js";

/** Normal requests and older packs retain the original operation limit. */
export const BLOCK_WRITE_BATCH_LIMIT = 64;
/** Negotiated groups of small writes cover at most 4,096 cells. */
export const SMALL_WRITE_BATCH_LIMIT = 256;
export const SMALL_WRITE_VOLUME = 16;

export interface BlockWriteOperation {
  from: Point;
  to: Point;
  blockId: string;
  states?: Record<string, string | number | boolean>;
}

export interface TaskBlockWriteBatchOp {
  type: "blockWriteBatchOp";
  id: string;
  operations: BlockWriteOperation[];
  stopOnError: boolean;
  requireLoaded?: boolean;
  smallWrites?: true;
}

export function writeVolume({ from, to }: BlockWriteOperation): number {
  return (
    (Math.abs(to.x - from.x) + 1) *
    (Math.abs(to.y - from.y) + 1) *
    (Math.abs(to.z - from.z) + 1)
  );
}

/** Validate the entire group before executing the first mutation. */
export function validWriteBatch(
  operations: BlockWriteOperation[],
  smallWrites = false
): boolean {
  if (!Array.isArray(operations) || operations.length === 0) return false;
  if (!smallWrites) return operations.length <= BLOCK_WRITE_BATCH_LIMIT;
  return (
    operations.length <= SMALL_WRITE_BATCH_LIMIT &&
    operations.every(
      (op) => op?.from && op.to && writeVolume(op) <= SMALL_WRITE_VOLUME
    )
  );
}

export interface BlockWriteReceipt {
  success: boolean;
  /** Confirmed native placement count; omitted by legacy adapters. */
  placed?: number;
  error?: string;
}

export interface BlockWriteBatchOptions {
  requireLoaded?: boolean;
  /** Stop after the first failed operation. Defaults to true. */
  stopOnError?: boolean;
}
