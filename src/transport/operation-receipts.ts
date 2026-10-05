import type { TaskResult } from "./pack-bridge.js";

export function receiptOwner(access?: {
  role: string;
  principal: string;
}): string {
  return JSON.stringify([
    access?.role ?? "admin",
    access?.principal ?? "admin",
  ]);
}

interface Receipt {
  id: string;
  generation: string | null;
  outcome: "pending" | "completed" | "unknown" | "not_started";
  createdAt: number;
  expiresAt: number;
  result?: TaskResult;
  detailUnavailable?: boolean;
}

/** Best-effort reconciliation, scoped to the originating authenticated principal. */
export class OperationReceipts {
  private readonly entries = new Map<
    string,
    { owner: string; receipt: Receipt; bytes: number }
  >();
  constructor(
    private readonly now: () => number = Date.now,
    private readonly limits = {
      entries: 512,
      bytes: 16 * 1024 * 1024,
      ttlMs: 300_000,
    }
  ) {}

  private prune(): void {
    for (const [id, entry] of this.entries)
      if (entry.receipt.expiresAt <= this.now()) this.entries.delete(id);
    let bytes = [...this.entries.values()].reduce(
      (sum, entry) => sum + entry.bytes,
      0
    );
    while (
      this.entries.size > this.limits.entries ||
      bytes > this.limits.bytes
    ) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      bytes -= oldest[1].bytes;
      this.entries.delete(oldest[0]);
    }
  }

  start(id: string, owner: string, generation: string | null): void {
    this.entries.set(id, {
      owner,
      bytes: 256,
      receipt: {
        id,
        generation,
        outcome: "pending",
        createdAt: this.now(),
        expiresAt: this.now() + this.limits.ttlMs,
      },
    });
    this.prune();
  }

  settle(id: string, outcome: "unknown" | "not_started"): void {
    const entry = this.entries.get(id);
    if (entry && entry.receipt.outcome !== "completed")
      entry.receipt.outcome = outcome;
  }

  complete(result: TaskResult, generation: string | null): void {
    this.prune();
    const entry = this.entries.get(result.id);
    if (
      !entry ||
      entry.receipt.generation !== generation ||
      entry.receipt.outcome === "completed"
    )
      return;
    const bytes = Buffer.byteLength(JSON.stringify(result));
    entry.receipt.outcome = "completed";
    if (result.detailUnavailable) entry.receipt.detailUnavailable = true;
    if (bytes > this.limits.bytes / 2) entry.receipt.detailUnavailable = true;
    else {
      entry.receipt.result = result;
      entry.bytes += bytes;
    }
    this.prune();
  }

  read(id: string, owner: string): Receipt | undefined {
    this.prune();
    const entry = this.entries.get(id);
    return entry?.owner === owner ? structuredClone(entry.receipt) : undefined;
  }
}
