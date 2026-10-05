/** In-memory receipts for this pack generation. Retry delivery, never execution. */
export class ResultOutbox<R extends { id: string }> {
  private readonly entries = new Map<
    string,
    { result: R; bytes: number; expiresAt: number }
  >();
  private bytes = 0;
  private sending: Promise<void> | undefined;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly limits = {
      entries: 512,
      bytes: 8 * 1024 * 1024,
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
      if (entry.expiresAt <= this.now()) this.remove(id);
  }

  retain(result: R): void {
    this.prune();
    // Three bytes per UTF-16 code unit is a conservative UTF-8 bound and
    // does not require Node or TextEncoder in the Bedrock scripting runtime.
    let bytes = JSON.stringify(result).length * 3;
    if (bytes > this.limits.bytes && this.compact) {
      result = this.compact(result);
      bytes = JSON.stringify(result).length * 3;
    }
    if (bytes > this.limits.bytes) throw new Error("RESULT_OUTBOX_BYTES_LIMIT");
    this.remove(result.id);
    while (
      this.entries.size >= this.limits.entries ||
      this.bytes + bytes > this.limits.bytes
    ) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    this.entries.set(result.id, {
      result,
      bytes,
      expiresAt: this.now() + this.limits.ttlMs,
    });
    this.bytes += bytes;
  }

  flush(post: (results: R[]) => Promise<unknown>): Promise<void> {
    if (this.sending) return this.sending;
    this.sending = this.drain(post).finally(() => {
      this.sending = undefined;
    });
    return this.sending;
  }

  private async drain(post: (results: R[]) => Promise<unknown>): Promise<void> {
    this.prune();
    while (this.entries.size) {
      const batch = [...this.entries.values()].slice(0, 20);
      await post(batch.map((entry) => entry.result));
      for (const entry of batch)
        if (this.entries.get(entry.result.id) === entry)
          this.remove(entry.result.id);
      this.prune();
    }
  }
}
