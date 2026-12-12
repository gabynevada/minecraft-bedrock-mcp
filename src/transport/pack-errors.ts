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
    this.retryable = outcome === "not_started" && code !== "WORLD_CHANGED";
  }
}
