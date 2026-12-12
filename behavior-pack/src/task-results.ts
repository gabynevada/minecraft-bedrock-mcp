import type { Task } from "./task-protocol.js";

/** Flush cheap results before a handler likely to span multiple ticks. Small
 * region slices stay grouped just like the existing sparse scan batches. */
export function flushBeforeTask(task: Task): boolean {
  return (
    (task.type === "blockQueryOp" &&
      (task.op === "view" ||
        task.op === "find" ||
        (task.op === "heightmap" && (task.count ?? 0) > 256) ||
        (task.op === "scan_region" && (task.count ?? 0) > 512))) ||
    task.type === "blockWriteBatchOp" ||
    task.type === "blockWriteOp" ||
    (task.type === "biomeOp" && task.op === "locate")
  );
}

/** Publish completed prefixes while the next handler works. At most one POST
 * is in flight; buffered results are bounded by the dispatched batch size. */
export async function runTaskBatch<T, R>(
  tasks: T[],
  execute: (task: T) => Promise<R>,
  post: (results: R[]) => Promise<unknown>,
  now: () => number,
  expensive: (task: T) => boolean,
  retain?: (result: R) => void
): Promise<void> {
  let buffered: R[] = [];
  let inFlight: Promise<void> | undefined;
  let error: unknown;
  let failed = false;
  let lastFlush = now();
  const flush = (): void => {
    if (inFlight || buffered.length === 0 || failed) return;
    const results = buffered;
    buffered = [];
    lastFlush = now();
    inFlight = post(results).then(
      () => {
        inFlight = undefined;
      },
      (reason: unknown) => {
        failed = true;
        error = reason;
        inFlight = undefined;
      }
    );
  };
  try {
    for (let i = 0; i < tasks.length; i++) {
      if (failed) throw error;
      const next = tasks[i + 1];
      const result = await execute(tasks[i]!);
      retain?.(result);
      buffered.push(result);
      if (
        buffered.length >= 20 ||
        now() - lastFlush >= 100 ||
        (next !== undefined && expensive(next))
      )
        flush();
    }
  } finally {
    await inFlight;
    // A later handler exception must not discard already completed work.
    flush();
    await inFlight;
  }
  if (failed) throw error;
}
