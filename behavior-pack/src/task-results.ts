import type { Task, ReadDispatch } from "./task-protocol.js";

/** The pack has a single serial poll loop. Only the current unacknowledged
 * dispatch can be offered again, even after re-registering with the bridge. */
export class ReadInbox {
  accepted = "";
  constructor(private readonly generation: string) {}
  accept(dispatch: ReadDispatch): Task[] {
    if (
      dispatch.generation !== this.generation ||
      typeof dispatch.dispatchId !== "string" ||
      !dispatch.dispatchId ||
      !Array.isArray(dispatch.tasks) ||
      !dispatch.tasks.length ||
      dispatch.tasks.length > 20 ||
      dispatch.tasks.some((t) => t.type !== "blockQueryOp" || !t.id) ||
      new Set(dispatch.tasks.map((t) => t.id)).size !== dispatch.tasks.length
    )
      throw new Error("Invalid read dispatch");
    if (dispatch.dispatchId === this.accepted) return [];
    this.accepted = dispatch.dispatchId;
    return dispatch.tasks;
  }
}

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
  post: (results: R[], final: boolean) => Promise<unknown>,
  now: () => number,
  expensive: (task: T) => boolean,
  retain?: (result: R, remaining: number) => void,
  delivery?: { underPressure: () => boolean; skipped: (task: T) => R }
): Promise<void> {
  let buffered: R[] = [];
  let inFlight: Promise<void> | undefined;
  let error: unknown;
  let failed = false;
  let lastFlush = now();
  let complete = false;
  let started = 0;
  const flush = (): void => {
    if (inFlight || buffered.length === 0 || failed) return;
    const results = buffered;
    buffered = [];
    lastFlush = now();
    inFlight = post(results, complete).then(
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
      started = i + 1;
      const result = await execute(tasks[i]!);
      retain?.(result, tasks.length - started);
      buffered.push(result);
      complete = i === tasks.length - 1;
      if (delivery?.underPressure()) {
        await inFlight;
        flush();
        await inFlight;
      } else if (
        buffered.length >= 20 ||
        now() - lastFlush >= 100 ||
        (next !== undefined && expensive(next))
      )
        flush();
    }
  } finally {
    // Only untouched tasks have proof of non-execution. A started handler
    // that threw or lost its response stays uncertain until reconciled.
    if (delivery && retain)
      for (let i = started; i < tasks.length; i++) {
        const skipped = delivery.skipped(tasks[i]!);
        retain(skipped, tasks.length - i - 1);
        buffered.push(skipped);
      }
    await inFlight;
    // A later handler exception must not discard already completed work.
    flush();
    await inFlight;
  }
  if (failed) throw error;
}
