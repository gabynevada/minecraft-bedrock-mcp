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

  private retainedBytes = 0;
  private lastCreated = -Infinity;

  private remove(id: string): void {
    const entry = this.entries.get(id);
    if (entry) {
      this.retainedBytes -= entry.bytes;
      this.entries.delete(id);
    }
  }

  private prune(now = this.now()): void {
    // Equal TTLs make insertion order expiry order. Completion never renews a receipt.
    for (const [id, entry] of this.entries) {
      if (
        entry.receipt.expiresAt > now &&
        this.entries.size <= this.limits.entries &&
        this.retainedBytes <= this.limits.bytes
      )
        break;
      this.remove(id);
    }
  }

  start(id: string, owner: string, generation: string | null): void {
    const now = this.now();
    // A backwards clock jump must not hide an earlier expiry behind a later one.
    this.lastCreated = Math.max(this.lastCreated, now);
    this.remove(id);
    this.retainedBytes += 256;
    this.entries.set(id, {
      owner,
      bytes: 256,
      receipt: {
        id,
        generation,
        outcome: "pending",
        createdAt: now,
        expiresAt: this.lastCreated + this.limits.ttlMs,
      },
    });
    this.prune(now);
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
      this.retainedBytes += bytes;
    }
    this.prune();
  }

  read(id: string, owner: string): Receipt | undefined {
    this.prune();
    const entry = this.entries.get(id);
    return entry?.owner === owner ? structuredClone(entry.receipt) : undefined;
  }
}
