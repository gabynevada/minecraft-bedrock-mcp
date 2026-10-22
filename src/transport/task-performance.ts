import type { Task } from "./pack-bridge.js";

/** Only explicitly read-only operations may pass each other. Everything else
 * is an ordering barrier, including commands and agent/job operations. */
export function readCost(task: Task): number | undefined {
  switch (task.type) {
    case "blockQueryOp":
      if (task.op === "get") return 1;
      if (task.op === "loaded") return 2;
      if (task.op === "scan_region")
        return Math.max(10, Math.ceil((task.count ?? 512) / 512) * 10);
      if (task.op === "scan")
        return Math.max(
          10,
          Math.ceil((task.locations?.length ?? 512) / 512) * 10
        );
      if (task.op === "heightmap")
        return Math.max(
          10,
          Math.ceil((task.columns?.length ?? 256) / 256) * 10
        );
      if (task.op === "view")
        return Math.max(10, Math.ceil(taskWorkUnits(task) / 1024) * 10);
      if (task.op === "find")
        return Math.max(10, Math.ceil(taskWorkUnits(task) / 512) * 10);
      return 10;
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

function fillCost(
  from: { x: number; y: number; z: number } | undefined,
  to: { x: number; y: number; z: number } | undefined
): number {
  if (
    !from ||
    !to ||
    ![from.x, from.y, from.z, to.x, to.y, to.z].every(Number.isSafeInteger)
  )
    return 40;
  const volume =
    (Math.abs(to.x - from.x) + 1) *
    (Math.abs(to.y - from.y) + 1) *
    (Math.abs(to.z - from.z) + 1);
  return Number.isSafeInteger(volume)
    ? Math.max(1, Math.min(40, Math.ceil(volume / 512)))
    : 40;
}

function mutationCost(task: Task): number {
  if (task.type === "blockWriteOp")
    return task.op === "set" ? 1 : fillCost(task.from, task.to);
  if (task.type === "blockWriteBatchOp")
    return Math.max(
      1,
      Math.min(
        40,
        task.operations.reduce(
          (sum, operation) => sum + fillCost(operation.from, operation.to),
          0
        )
      )
    );
  // Opaque commands have no reliable work estimate. Preserve the task-count
  // limit for these and cheap native agent/job operations.
  return 1;
}

/** State belongs to one bridge, and contains no wire-visible caller identity. */
export interface DispatchState {
  lastOwner?: string;
}

/** Bound each serial pack batch so newly queued work can enter the next poll.
 * Rotate controllers inside read segments; aged reads retain FIFO priority.
 * Neither fairness nor cost selection may move a read across a mutation. */
export function takeTasks(
  queue: Task[],
  queuedAt: (id: string) => number,
  now: number,
  limit = 20,
  options: {
    ownerOf?: (id: string) => string;
    state?: DispatchState;
    budget?: number;
  } = {}
): Task[] {
  const result: Task[] = [];
  const state = options.state ?? {};
  // Two full region/view slices fit; estimates bound admission, not the
  // duration of atomic native calls. The pack still executes serially and yields.
  const budget = options.budget ?? 80;
  const ownerOf = options.ownerOf ?? (() => "");
  let spent = 0;
  while (result.length < limit && queue.length > 0) {
    let index = 0;
    if (readCost(queue[0]!) !== undefined) {
      let end = 0;
      while (end < queue.length && readCost(queue[end]!) !== undefined) end++;
      const prefix = queue.slice(0, end);
      const aged = prefix.findIndex((task) => now - queuedAt(task.id) >= 1000);
      if (aged >= 0) {
        index = aged;
      } else {
        const owners = [...new Set(prefix.map((task) => ownerOf(task.id)))];
        const previous = owners.indexOf(state.lastOwner ?? "");
        const owner = owners[(previous + 1) % owners.length]!;
        let cheapest = Infinity;
        for (let i = 0; i < prefix.length; i++) {
          const task = prefix[i]!;
          const cost = readCost(task)!;
          if (ownerOf(task.id) === owner && cost < cheapest) {
            index = i;
            cheapest = cost;
          }
        }
      }
    }
    const task = queue[index]!;
    const cost = readCost(task) ?? mutationCost(task);
    // Always admit one task, even if its estimate exceeds the whole budget.
    if (result.length > 0 && spent + cost > budget) break;
    queue.splice(index, 1);
    result.push(task);
    spent += cost;
    if (readCost(task) !== undefined) state.lastOwner = ownerOf(task.id);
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
  if (task.op === "scan_region") return task.count ?? 0;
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
