import type { BlockWriteReceipt } from "../../types/block-writes.js";

/** The pack explicitly declined the entire guarded batch before any writes. */
export class RegionNotLoadedError extends Error {}

/** The bridge did not acknowledge a dispatched write; replay is unsafe. */
export class UncertainBlockWriteError extends Error {
  constructor(
    message: string,
    readonly acknowledgedReceipts: readonly BlockWriteReceipt[] = []
  ) {
    super(message);
    this.name = "UncertainBlockWriteError";
  }
}
