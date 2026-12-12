import { SCAN_LIMITS } from "../utils/constants/scan-limits.js";
import type { PackMetrics } from "./task-protocol.js";

export const WORK_POLICY = {
  permits: 8,
  concurrentBatches: 4,
  scansPerPool: 4,
  costPerPermit: 10,
  groupedWriteCost: 40,
  maxTasksPerPoll: 20,
  maxPending: 512,
  maxTaskBytes: 2_097_152,
  maxPendingBytes: 8_388_608,
  agePriorityMs: 1000,
} as const;

const units = {
  cells: SCAN_LIMITS.VOLUME_BATCH,
  columns: SCAN_LIMITS.SURFACE_BATCH,
  rays: 2048,
  materials: SCAN_LIMITS.MATERIAL_BATCH,
};
export function readPermits(kind: keyof typeof units, count: number) {
  return Math.max(1, Math.ceil(count / units[kind]));
}
export const NORMAL_BUDGET = WORK_POLICY.permits * WORK_POLICY.costPerPermit;

/** Two consecutive ~5s windows prevent a single hitch or GC pause from
 * changing dispatch. A missed heartbeat must not throttle a future world. */
export class DispatchBudget {
  private slow = 0;
  private healthy = 0;
  private reduced = false;
  private sampledAt = 0;
  private pack: PackMetrics["work"] | undefined;
  private expire(now: number) {
    if (now - this.sampledAt > 20_000) this.reset();
  }
  reset() {
    this.slow = 0;
    this.healthy = 0;
    this.reduced = false;
    this.pack = undefined;
  }
  observe({ tickIntervalsMs, work }: PackMetrics, now: number) {
    if (
      !Array.isArray(tickIntervalsMs) ||
      tickIntervalsMs.length < 100 ||
      tickIntervalsMs.length > 256 ||
      tickIntervalsMs.some((ms) => !Number.isFinite(ms) || ms < 0)
    )
      return;
    this.expire(now);
    this.sampledAt = now;
    const fraction =
      tickIntervalsMs.filter((ms) => ms > 75).length / tickIntervalsMs.length;
    this.slow = fraction >= 0.2 ? this.slow + 1 : 0;
    this.healthy = fraction <= 0.05 ? this.healthy + 1 : 0;
    if (this.slow >= 2) this.reduced = true;
    if (this.healthy >= 2) this.reduced = false;
    if (work) {
      const { activeJobs, bufferedOperations, bufferedBytes, yields } = work;
      if (
        [activeJobs, bufferedOperations, bufferedBytes, yields].every(
          (n) => Number.isSafeInteger(n) && n >= 0
        )
      ) {
        this.pack = { activeJobs, bufferedOperations, bufferedBytes, yields };
        for (const key of ["compactedReceipts", "expiredReceipts"] as const) {
          const n = work[key];
          if (n !== undefined && Number.isSafeInteger(n) && n >= 0)
            this.pack[key] = n;
        }
      }
    }
  }
  current(now: number) {
    this.expire(now);
    return this.reduced ? NORMAL_BUDGET / 2 : NORMAL_BUDGET;
  }
  snapshot(now: number) {
    return {
      budget: this.current(now),
      normalBudget: NORMAL_BUDGET,
      pack: this.pack ?? null,
    };
  }
}
