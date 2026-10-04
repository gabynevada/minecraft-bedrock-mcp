/** A lost acknowledgement is not evidence that a dispatched operation failed. */
export class PackTaskError extends Error {
  readonly retryable: boolean;
  constructor(
    message: string,
    readonly outcome: "unknown" | "not_started",
    readonly code: string
  ) {
    super(message);
    this.name = "PackTaskError";
    this.retryable = outcome === "not_started";
  }
}
