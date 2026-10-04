import type { Task } from "./pack-bridge.js";

/** Only explicitly read-only operations may pass each other. Everything else
 * is an ordering barrier, including commands and agent/job operations. */
export function readCost(task: Task): number | undefined {
  switch (task.type) {
    case "blockQueryOp":
      return task.op === "get" ? 1 : task.op === "loaded" ? 2 : 10;
    case "worldOp":
    case "playerOp":
    case "scoreboardOp":
    case "dimQuery":
      return 1;
    case "entityOp":
      return task.op === "query" || task.op === "count" ? 2 : undefined;
    case "biomeOp":
      return task.op === "locate" ? 20 : 2;
    case "persistOp":
      return task.op === "get" || task.op === "list_keys" ? 1 : undefined;
    default:
      return undefined;
  }
}

/** Short reads first within each uninterrupted read segment. After one second
 * a queued read takes FIFO priority. Never cross a mutation barrier. */
export function takeTasks(
  queue: Task[],
  queuedAt: (id: string) => number,
  now: number,
  limit = 20
): Task[] {
  const result: Task[] = [];
  while (result.length < limit && queue.length > 0) {
    if (readCost(queue[0]!) === undefined) {
      result.push(queue.shift()!);
      continue;
    }
    let end = 0;
    while (end < queue.length && readCost(queue[end]!) !== undefined) end++;
    const prefix = queue.slice(0, end).map((task, index) => ({ task, index }));
    prefix.sort((a, b) => {
      const aCost = now - queuedAt(a.task.id) >= 1000 ? -1 : readCost(a.task)!;
      const bCost = now - queuedAt(b.task.id) >= 1000 ? -1 : readCost(b.task)!;
      return aCost - bCost || a.index - b.index;
    });
    const selected = prefix.slice(0, limit - result.length);
    const ids = new Set(selected.map(({ task }) => task.id));
    queue.splice(
      0,
      end,
      ...queue.slice(0, end).filter((task) => !ids.has(task.id))
    );
    result.push(...selected.map(({ task }) => task));
  }
  return result;
}

class Samples {
  private values: number[] = [];
  private next = 0;
  count = 0;
  total = 0;
  max = 0;
  add(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.values[this.next] = value;
    this.next = (this.next + 1) % 256;
    this.count++;
    this.total += value;
    this.max = Math.max(this.max, value);
  }
  snapshot() {
    const sorted = [...this.values].sort((a, b) => a - b);
    const percentile = (p: number): number =>
      sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
    return {
      count: this.count,
      mean: this.count ? this.total / this.count : 0,
      max: this.max,
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      recentSamples: sorted.length,
    };
  }
}

interface TaskStats {
  completed: number;
  failed: number;
  cancelled: number;
  timedOut: number;
  inputBytes: number;
  workUnits: number;
  queueMs: Samples;
  roundTripMs: Samples;
  executionMs: Samples;
}

export function taskWorkUnits(task: Task): number {
  if (task.type === "blockWriteBatchOp") return task.operations.length;
  if (task.type !== "blockQueryOp") return 1;
  if (task.locations) return task.locations.length;
  if (task.columns) return task.columns.length;
  if (task.op === "view")
    return (task.width ?? 0) * ((task.rowEnd ?? 0) - (task.rowStart ?? 0));
  if (task.from && task.to)
    return (
      (Math.abs(task.to.x - task.from.x) + 1) *
      (Math.abs(task.to.y - task.from.y) + 1) *
      (Math.abs(task.to.z - task.from.z) + 1)
    );
  return 1;
}

/** Bounded per-operation samples; never retain task payloads or player names. */
export class TaskPerformance {
  private readonly tasks = new Map<string, TaskStats>();
  private readonly tickIntervals = new Samples();
  private tickIntervalsOver75Ms = 0;

  record(
    task: Task,
    sample: {
      outcome: "completed" | "failed" | "cancelled" | "timedOut";
      bytes: number;
      queueMs: number;
      roundTripMs: number;
      executionMs?: number;
    }
  ): void {
    const key = task.type + ("op" in task ? `.${task.op}` : "");
    let stats = this.tasks.get(key);
    if (!stats) {
      if (this.tasks.size >= 64) return;
      stats = {
        completed: 0,
        failed: 0,
        cancelled: 0,
        timedOut: 0,
        inputBytes: 0,
        workUnits: 0,
        queueMs: new Samples(),
        roundTripMs: new Samples(),
        executionMs: new Samples(),
      };
      this.tasks.set(key, stats);
    }
    stats[sample.outcome]++;
    stats.inputBytes += sample.bytes;
    stats.workUnits += taskWorkUnits(task);
    stats.queueMs.add(sample.queueMs);
    stats.roundTripMs.add(sample.roundTripMs);
    if (sample.executionMs !== undefined)
      stats.executionMs.add(sample.executionMs);
  }

  ticks(intervals: number[]): void {
    for (const ms of intervals.slice(0, 256)) {
      this.tickIntervals.add(ms);
      if (Number.isFinite(ms) && ms > 75) this.tickIntervalsOver75Ms++;
    }
  }

  snapshot() {
    return {
      sampleWindow: 256,
      tasks: Object.fromEntries(
        [...this.tasks].map(([key, stats]) => [
          key,
          {
            ...stats,
            queueMs: stats.queueMs.snapshot(),
            roundTripMs: stats.roundTripMs.snapshot(),
            executionMs: stats.executionMs.snapshot(),
          },
        ])
      ),
      tickIntervalsMs: this.tickIntervals.snapshot(),
      tickIntervalsOver75Ms: this.tickIntervalsOver75Ms,
    };
  }
}
