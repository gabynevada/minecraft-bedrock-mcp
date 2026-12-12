import { PACK_LIMITS } from "./task-protocol.js";

/** In-memory receipts for this pack generation. Retry delivery, never execution. */
export class ResultOutbox<R extends { id: string }> {
  private readonly entries = new Map<
    string,
    { json: string; bytes: number; expiresAt: number }
  >();
  private bytes = 0;
  private sending: Promise<void> | undefined;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly limits: {
      entries: number;
      bytes: number;
      ttlMs: number;
    } = {
      entries: PACK_LIMITS.results,
      bytes: PACK_LIMITS.resultBytes,
      ttlMs: 300_000,
    },
    private readonly compact?: (result: R) => R
  ) {}

  private remove(id: string): void {
    const entry = this.entries.get(id);
    if (entry) this.bytes -= entry.bytes;
    this.entries.delete(id);
  }

  private prune(): void {
    for (const [id, entry] of this.entries)
      if (entry.expiresAt <= this.now()) {
        this.remove(id);
        this.expired++;
      }
  }

  /** Pause the producer until the outstanding POST drains large payloads. */
  get underPressure(): boolean {
    return this.bytes >= this.limits.bytes / 2;
  }

  compacted = 0;
  expired = 0;

  retain(result: R, remaining = 0): void {
    this.prune();
    // Three bytes per UTF-16 code unit is a conservative UTF-8 bound and
    // does not require Node or TextEncoder in the Bedrock scripting runtime.
    // Retain the exact bytes measured here. Retrying delivery must not
    // re-serialize large ray arrays or observe later changes to task data.
    let json = JSON.stringify(result);
    let bytes = json.length * 3;
    // IDs are native task UUIDs. Reserve room even for a compact 1024-unit
    // message fully escaped by JSON, plus the envelope, for every later task.
    const previous = this.entries.get(result.id);
    const available =
      this.limits.bytes -
      this.bytes +
      (previous?.bytes ?? 0) -
      remaining * 24 * 1024;
    if (bytes > available && this.compact) {
      json = JSON.stringify(this.compact(result));
      bytes = json.length * 3;
      this.compacted++;
    }
    if (
      bytes > available ||
      (!previous && this.entries.size + remaining >= this.limits.entries)
    )
      throw new Error("RESULT_OUTBOX_CAPACITY");
    this.remove(result.id);
    this.entries.set(result.id, {
      json,
      bytes,
      expiresAt: this.now() + this.limits.ttlMs,
    });
    this.bytes += bytes;
  }

  flush(
    generation: string,
    post: (body: string) => Promise<unknown>
  ): Promise<void> {
    if (this.sending) return this.sending;
    this.sending = this.drain(generation, post).finally(() => {
      this.sending = undefined;
    });
    return this.sending;
  }

  private async drain(
    generation: string,
    post: (body: string) => Promise<unknown>
  ): Promise<void> {
    this.prune();
    while (this.entries.size) {
      const batch = [...this.entries].slice(0, 20);
      const rows = batch.map(([, entry]) => entry.json).join(",");
      await post(
        `{"generation":${JSON.stringify(generation)},"results":[${rows}]}`
      );
      for (const [id, entry] of batch)
        if (this.entries.get(id) === entry) this.remove(id);
      this.prune();
    }
  }
}
