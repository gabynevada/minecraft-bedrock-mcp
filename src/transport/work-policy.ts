import { SCAN_LIMITS } from "../utils/constants/scan-limits.js";
import type { PackMetrics } from "./task-protocol.js";

/** Every exchange with the pack takes about two ticks whatever it carries, so
 * the permits fit all 16 slices of a maximum-size region at once. The pack
 * spreads the work over ticks itself (`WORK_LIMITS` in its work-budget.ts). */
export const WORK_POLICY = {
  permits: 64,
  concurrentBatches: 16,
  // An agent's next action would wait behind all of that. While agents act, or
  // the game cannot keep up, scans count for more, so that two slices are under
  // way at a time.
  gentleFactor: 8,
  agentQuietMs: 10_000,
  scansPerPool: 4,
  costPerPermit: 10,
  // Two extended write groups fit into one poll.
  groupedWriteCost: 320,
  maxTasksPerPoll: 20,
  maxPending: 512,
  maxTaskBytes: 2_097_152,
  maxPendingBytes: 8_388_608,
  agePriorityMs: 1000,
} as const;

const units = {
  cells: SCAN_LIMITS.VOLUME_BATCH,
  columns: SCAN_LIMITS.SURFACE_BATCH,
  // A normal view batch has 3,840 rays, so four are under way at a time. More
  // would hold up others for over a second and hardly make a picture faster.
  rays: 256,
  materials: SCAN_LIMITS.MATERIAL_BATCH,
};
export function readPermits(kind: keyof typeof units, count: number) {
  return Math.max(1, Math.ceil(count / units[kind]));
}
export const NORMAL_BUDGET = WORK_POLICY.permits * WORK_POLICY.costPerPermit;
/** One full region slice, for a game that cannot keep up. */
export const REDUCED_BUDGET = 40;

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
  isReduced(now: number) {
    this.expire(now);
    return this.reduced;
  }
  current(now: number) {
    return this.isReduced(now) ? REDUCED_BUDGET : NORMAL_BUDGET;
  }
  snapshot(now: number) {
    return {
      budget: this.current(now),
      normalBudget: NORMAL_BUDGET,
      pack: this.pack ?? null,
    };
  }
}
