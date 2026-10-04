import type { BlockWriteReceipt } from "../../types/block-writes.js";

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
