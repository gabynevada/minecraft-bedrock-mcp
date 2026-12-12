import { WORK_POLICY, NORMAL_BUDGET, readPermits } from "./work-policy.js";
import { Samples } from "../utils/samples.js";
import type { Task } from "./pack-bridge.js";

/** Only explicitly read-only operations may pass each other. Everything else
 * is an ordering barrier, including commands and agent/job operations. */
export function readCost(task: Task): number | undefined {
  switch (task.type) {
    case "blockQueryOp":
      if (task.op === "get") return 1;
      if (task.op === "loaded") return 2;
      // Selected ranges are charged for the whole slice at admission and
      // dispatch. Completion telemetry counts only the selected positions.
      return (
        WORK_POLICY.costPerPermit *
        readPermits(
          task.op === "view"
            ? "rays"
            : task.op === "heightmap"
              ? "columns"
              : task.op === "defaults"
                ? "materials"
                : "cells",
          task.op === "scan_region" ? (task.count ?? 0) : taskWorkUnits(task)
        )
      );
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
  limit: number = WORK_POLICY.maxTasksPerPoll,
  options: {
    ownerOf?: (id: string) => string;
    state?: DispatchState;
    budget?: number;
  } = {}
): Task[] {
  const result: Task[] = [];
  const state = options.state ?? {};
  // Two full region slices, four view batches or two extended write groups
  // fit. Grouped writes still form ordering barriers, just like other mutations.
  const budget = options.budget ?? NORMAL_BUDGET;
  const ownerOf = options.ownerOf ?? (() => "");
  let spent = 0;
  while (result.length < limit && queue.length > 0) {
    let index = 0;
    if (readCost(queue[0]!) !== undefined) {
      let end = 0;
      while (end < queue.length && readCost(queue[end]!) !== undefined) end++;
      const prefix = queue.slice(0, end);
      const aged = prefix.findIndex(
        (task) => now - queuedAt(task.id) >= WORK_POLICY.agePriorityMs
      );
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
    const cost =
      task.type === "blockWriteBatchOp" && task.smallWrites
        ? WORK_POLICY.groupedWriteCost
        : (readCost(task) ?? 1);
    // Always admit one task, even if its estimate exceeds the whole budget.
    if (result.length > 0 && spent + cost > budget) break;
    queue.splice(index, 1);
    result.push(task);
    spent += cost;
    if (readCost(task) !== undefined) state.lastOwner = ownerOf(task.id);
  }
  return result;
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

export function taskWorkUnits(task: Task, data?: unknown): number {
  if (task.type === "blockWriteBatchOp") return task.operations.length;
  if (task.type !== "blockQueryOp") return 1;
  if (
    task.op === "view" &&
    task.guard &&
    (data as { notReady?: boolean } | undefined)?.notReady === true
  )
    return 0;
  if (task.op === "scan_region") {
    const proof = data as
      | { uniform?: unknown; base?: unknown; count?: number; offset?: number }
      | undefined;
    if (
      task.probeUniform &&
      task.from &&
      task.to &&
      (proof?.uniform || (task.probeSparse && proof?.base)) &&
      proof.offset === 0
    ) {
      const count =
        (task.to.x - task.from.x + 1) *
        (task.to.y - task.from.y + 1) *
        (task.to.z - task.from.z + 1);
      if (proof.count === count) return count;
    }
    return (
      task.ranges?.reduce((sum, [, length]) => sum + length, 0) ??
      task.count ??
      0
    );
  }
  if (task.op === "defaults") return task.blockTypes?.length ?? 0;
  if (task.locations) return task.locations.length;
  if (task.columns) return task.columns.length;
  if (task.op === "heightmap") return task.count ?? 0;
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
      data?: unknown;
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
    stats.workUnits += taskWorkUnits(task, sample.data);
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
