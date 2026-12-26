import { agentContext } from "../agent/context.js";
import { SCAN_LIMITS } from "./constants/scan-limits.js";
import { WORK_POLICY } from "../transport/work-policy.js";
import { Samples } from "./samples.js";

interface WaitingRead {
  /** Asked when the read has its turn, since it can change while it waits. */
  cost: () => number;
  admit: (cost: number) => void;
}

/** Weighted capacity with round-robin admission by controller. */
class ReadPool {
  private available: number;
  private waiting = 0;
  private cancelled = 0;
  private readonly waitMs = new Samples();
  private readonly owners = new Map<string | symbol, WaitingRead[]>();

  constructor(private readonly capacity: number) {
    this.available = capacity;
  }

  snapshot() {
    return {
      capacity: this.capacity,
      inUse: this.capacity - this.available,
      waiting: this.waiting,
      cancelled: this.cancelled,
      waitMs: this.waitMs.snapshot(),
    };
  }

  acquire(
    owner: string | symbol,
    cost: () => number,
    signal?: AbortSignal
  ): Promise<() => void> {
    signal?.throwIfAborted();
    const units = cost();
    if (!Number.isSafeInteger(units) || units < 1 || units > this.capacity)
      throw new Error("Invalid read admission cost");
    const started = performance.now();
    this.waiting++;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const queue = this.owners.get(owner);
        if (!queue) return;
        const index = queue.indexOf(waiter);
        if (index < 0) return;
        this.waiting--;
        this.cancelled++;
        queue.splice(index, 1);
        if (queue.length === 0) this.owners.delete(owner);
        signal?.removeEventListener("abort", cancel);
        reject(signal?.reason ?? new Error("REQUEST_CANCELLED"));
        this.drain();
      };
      const waiter: WaitingRead = {
        cost,
        admit: (taken) => {
          this.waiting--;
          this.waitMs.add(performance.now() - started);
          signal?.removeEventListener("abort", cancel);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.available += taken;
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
      const cost = next.cost();
      if (cost > this.available) return;
      queue.shift();
      this.owners.delete(owner);
      if (queue.length > 0) this.owners.set(owner, queue);
      this.available -= cost;
      next.admit(cost);
    }
  }
}

// Reserve independent space for small scans so a backlog of maximum-size
// volumes cannot monopolize all available cell storage. Dispatch permits
// remain shared: one permit per 512 cells, 256 columns, or 256 rays.
const SMALL_SCAN = SCAN_LIMITS.MAX_HEIGHTMAP_COLUMNS;
const PERMITS = WORK_POLICY.permits;

class ReadAdmission {
  readonly smallScans = new ReadPool(WORK_POLICY.scansPerPool * SMALL_SCAN);
  readonly largeScans = new ReadPool(
    WORK_POLICY.scansPerPool * SCAN_LIMITS.MAX_VOLUME_CELLS
  );
  readonly permits = new ReadPool(PERMITS);
}

const pools = new WeakMap<object, ReadAdmission>();

function admission(scope: object): ReadAdmission {
  let pool = pools.get(scope);
  if (!pool) {
    pool = new ReadAdmission();
    pools.set(scope, pool);
  }
  return pool;
}

export function readAdmissionSnapshot(scope: object) {
  const pool = admission(scope);
  return {
    smallScans: pool.smallScans.snapshot(),
    largeScans: pool.largeScans.snapshot(),
    permits: pool.permits.snapshot(),
  };
}

/** Reserve cells before allocating observation arrays. Keep them reserved
 * through retries and lease cleanup, which never acquire another reservation.
 * Consumers retaining completed observations have their own separate caps. */
export async function withScanCapacity<T>(
  scope: object,
  cells: number,
  scan: (checkCancellation: () => void) => Promise<T>
): Promise<T> {
  const pools = admission(scope);
  const pool = cells <= SMALL_SCAN ? pools.smallScans : pools.largeScans;
  const context = agentContext.getStore();
  const connection =
    "connectionSignal" in scope && scope.connectionSignal instanceof AbortSignal
      ? scope.connectionSignal
      : undefined;
  const signal =
    connection && context?.signal
      ? AbortSignal.any([connection, context.signal])
      : (connection ?? context?.signal);
  const check = () => signal?.throwIfAborted();
  const release = await pool.acquire(
    context?.controllerKey ?? Symbol("scan"),
    () => cells,
    signal
  );
  try {
    check();
    const result = await scan(check);
    check();
    return result;
  } finally {
    release();
  }
}

/** Drain all admitted reads before returning so callers may safely release
 * chunk-loading leases. Fixed windows are the default. Independent compact
 * slices can refill a slot as it finishes, until a sibling signals failure. */
export async function readBatches<T>(
  items: readonly T[],
  batchSize: number,
  read: (batch: T[]) => Promise<boolean>,
  options?: {
    scope: object & { readonly gentleReads?: boolean };
    cost?: (batch: T[]) => number;
    rolling?: boolean;
    /** The cost already keeps others going, so it never rises. */
    alwaysGentle?: boolean;
  }
): Promise<void> {
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0)
    throw new Error("Read batch size must be a positive integer");
  const concurrency = WORK_POLICY.concurrentBatches;
  const context = agentContext.getStore();
  const owner = context?.controllerKey ?? Symbol("read invocation");
  const pool = options && admission(options.scope).permits;
  const check = () => context?.signal?.throwIfAborted();
  let next = 0;
  while (next < items.length) {
    check();
    const end = options?.rolling
      ? items.length
      : Math.min(next + batchSize * concurrency, items.length);
    let stopped = false;
    const worker = async () => {
      try {
        while (!stopped && next < end) {
          check();
          const batch = items.slice(next, next + batchSize);
          next += batchSize;
          const estimate = options?.cost?.(batch) ?? 1;
          const cost = () => {
            if (!Number.isFinite(estimate)) return PERMITS;
            const factor =
              options?.scope.gentleReads && !options.alwaysGentle
                ? WORK_POLICY.gentleFactor
                : 1;
            return Math.max(1, Math.min(PERMITS, Math.ceil(estimate) * factor));
          };
          const release = await pool?.acquire(owner, cost, context?.signal);
          try {
            check();
            if (options?.rolling && stopped) return;
            if (!(await read(batch))) stopped = true;
          } finally {
            release?.();
          }
        }
      } catch (error) {
        stopped = true;
        throw error;
      }
    };
    const length = Math.min(concurrency, Math.ceil((end - next) / batchSize));
    const results = await Promise.allSettled(Array.from({ length }, worker));
    check();
    const error = results.find((r) => r.status === "rejected");
    if (error?.status === "rejected") throw error.reason;
    if (stopped) return;
  }
}
