import type { ToolCallResult } from "../types.js";
import { UncertainBlockWriteError } from "../utils/integration/write-errors.js";

/** A lost acknowledgement is not evidence that a dispatched operation failed. */
export class PackTaskError extends Error {
  readonly retryable: boolean;
  constructor(
    message: string,
    readonly outcome: "unknown" | "not_started",
    readonly code: string,
    readonly operationId?: string
  ) {
    super(
      operationId
        ? `${message}. Reconcile receipt: minecraft://operations/${operationId}`
        : message
    );
    this.name = "PackTaskError";
    this.retryable =
      outcome === "not_started" &&
      code !== "WORLD_CHANGED" &&
      code !== "PACK_BATCH_INTERRUPTED";
  }
}

/** A thrown exception, by itself, never authorizes automatic replay. */
export function failureDetails(
  error: unknown
): Pick<ToolCallResult, "outcome" | "retryable" | "code"> {
  if (error instanceof PackTaskError)
    return {
      outcome: error.outcome,
      retryable: error.retryable,
      code: error.code,
    };
  if (error instanceof UncertainBlockWriteError)
    return { outcome: "unknown", retryable: false };
  return { retryable: false };
}
