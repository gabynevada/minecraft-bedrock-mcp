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

  // Reads are expendable under pressure. Keep unresolved mutations until
  // expiry or until the entire cache consists of unresolved mutations.
  private readonly reads = new Set<string>();
  private readonly ordinary = new Set<string>();
  private retainedBytes = 0;
  private lastCreated = -Infinity;

  private remove(id: string): void {
    const entry = this.entries.get(id);
    if (entry) {
      this.retainedBytes -= entry.bytes;
      this.entries.delete(id);
      this.reads.delete(id);
      this.ordinary.delete(id);
    }
  }

  private prune(now = this.now(), incomingMutation?: string): void {
    // Equal TTLs make insertion order expiry order. Completion never renews a receipt.
    for (const [id, entry] of this.entries) {
      if (entry.receipt.expiresAt > now) break;
      this.remove(id);
    }
    while (
      this.entries.size > this.limits.entries ||
      this.retainedBytes > this.limits.bytes
    ) {
      const ordinary = this.ordinary.values().next().value;
      const victim =
        this.reads.values().next().value ??
        (ordinary === incomingMutation ? undefined : ordinary) ??
        this.entries.keys().next().value;
      if (victim === undefined) break;
      this.remove(victim);
    }
  }

  start(
    id: string,
    owner: string,
    generation: string | null,
    readOnly = false
  ): void {
    const now = this.now();
    // A backwards clock jump must not hide an earlier expiry behind a later one.
    this.lastCreated = Math.max(this.lastCreated, now);
    this.remove(id);
    (readOnly ? this.reads : this.ordinary).add(id);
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
    this.prune(now, readOnly ? undefined : id);
  }

  settle(id: string, outcome: "unknown" | "not_started"): void {
    const entry = this.entries.get(id);
    if (entry && entry.receipt.outcome !== "completed") {
      entry.receipt.outcome = outcome;
      if (outcome === "unknown") this.ordinary.delete(id);
      else if (!this.reads.has(id)) this.ordinary.add(id);
    }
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
    // Successful bulk reads are already delivered to their caller. A lost
    // acknowledgement still gets full reconciliation when it arrives late.
    if (
      this.reads.has(result.id) &&
      entry.receipt.outcome === "pending" &&
      result.statusCode >= 0 &&
      result.data !== undefined
    ) {
      entry.receipt.outcome = "completed";
      entry.receipt.detailUnavailable = true;
      return;
    }
    if (!this.reads.has(result.id)) this.ordinary.add(result.id);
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
