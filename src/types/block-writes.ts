import type { Vector3 } from "./minecraft.js";

/** Hard cap for one ordered bridge write request. */
export const BLOCK_WRITE_BATCH_LIMIT = 64;

export interface BlockWriteOperation {
  from: Vector3;
  to: Vector3;
  blockId: string;
  states?: Record<string, string | number | boolean>;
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
