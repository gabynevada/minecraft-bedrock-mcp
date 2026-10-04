import { agentContext } from "../agent/context.js";

/** Keep a small window of reads in flight. Drain the entire window before
 * returning/throwing, so callers may safely release chunk-loading leases.
 * A false result stops later windows after a recoverable transport failure. */
export async function readBatches<T>(
  items: readonly T[],
  batchSize: number,
  read: (batch: T[]) => Promise<boolean>
): Promise<void> {
  const concurrency = 4;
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
        Promise.resolve().then(() => {
          check();
          return read(batch);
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
