import { agentContext } from "../agent/context.js";

interface WaitingRead {
  cost: number;
  admit: () => void;
}

/** Share admission across tools using the same World. A permit represents
 * roughly 512 cells, 256 columns, or 1024 rays, rather than one arbitrary call. */
class ReadPool {
  private available = 8;
  private readonly owners = new Map<string | symbol, WaitingRead[]>();

  acquire(
    owner: string | symbol,
    cost: number,
    signal?: AbortSignal
  ): Promise<() => void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const queue = this.owners.get(owner);
        if (!queue) return;
        const index = queue.indexOf(waiter);
        if (index < 0) return;
        queue.splice(index, 1);
        if (queue.length === 0) this.owners.delete(owner);
        signal?.removeEventListener("abort", cancel);
        reject(signal?.reason ?? new Error("REQUEST_CANCELLED"));
        this.drain();
      };
      const waiter: WaitingRead = {
        cost,
        admit: () => {
          signal?.removeEventListener("abort", cancel);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.available += cost;
            this.drain();
          });
        },
      };
      const queue = this.owners.get(owner);
      if (queue) queue.push(waiter);
      else this.owners.set(owner, [waiter]);
      signal?.addEventListener("abort", cancel, { once: true });
      this.drain();
    });
  }

  private drain(): void {
    while (this.owners.size > 0) {
      const [owner, queue] = this.owners.entries().next().value!;
      const next = queue[0]!;
      // Reserve the next turn for a heavy request rather than starving it
      // with an endless stream of smaller admissions.
      if (next.cost > this.available) return;
      queue.shift();
      this.owners.delete(owner);
      if (queue.length > 0) this.owners.set(owner, queue);
      this.available -= next.cost;
      next.admit();
    }
  }
}

const pools = new WeakMap<object, ReadPool>();

/** Keep a small window of reads in flight. Drain the entire window before
 * returning/throwing, so callers may safely release chunk-loading leases.
 * A false result stops later windows after a recoverable transport failure. */
export async function readBatches<T>(
  items: readonly T[],
  batchSize: number,
  read: (batch: T[]) => Promise<boolean>,
  options?: { scope: object; cost?: (batch: T[]) => number }
): Promise<void> {
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0)
    throw new Error("Read batch size must be a positive integer");
  const concurrency = 4;
  const context = agentContext.getStore();
  const owner = context?.controllerKey ?? Symbol("read invocation");
  let pool: ReadPool | undefined;
  if (options) {
    pool = pools.get(options.scope);
    if (!pool) {
      pool = new ReadPool();
      pools.set(options.scope, pool);
    }
  }
  const check = () => agentContext.getStore()?.signal?.throwIfAborted();
  for (let start = 0; start < items.length; start += batchSize * concurrency) {
    check();
    const pending: Promise<boolean>[] = [];
    for (
      let i = start;
      i < Math.min(items.length, start + batchSize * concurrency);
      i += batchSize
    ) {
      const batch = items.slice(i, i + batchSize);
      pending.push(
        Promise.resolve().then(async () => {
          check();
          const estimate = options?.cost?.(batch) ?? 1;
          const cost = Number.isFinite(estimate)
            ? Math.max(1, Math.min(8, Math.ceil(estimate)))
            : 8;
          const release = await pool?.acquire(owner, cost, context?.signal);
          try {
            check();
            return await read(batch);
          } finally {
            release?.();
          }
        })
      );
    }
    const results = await Promise.allSettled(pending);
    check();
    const error = results.find((r) => r.status === "rejected");
    if (error?.status === "rejected") throw error.reason;
    if (results.some((r) => r.status === "fulfilled" && !r.value)) return;
  }
}
