/** Metadata stays outside the model payload. Deadlines bound observation age. */
export interface DecisionContext {
  agentId: string;
  /** Optional bounded first-person PNG. Never included in decision history. */
  firstPersonPng?: string;
  priority?: "combat" | "routine";
  deadline?: number;
  onDispatch?: () => void;
}
interface Waiter {
  context: DecisionContext | undefined;
  deadline: number;
  signal: AbortSignal;
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}
/** Bounded admission, FIFO within priority with a routine turn every four
 * admissions under contention. One active and one pending request per agent;
 * new pending observations supersede old ones, never share their result. */
export class DecisionScheduler {
  private active = 0;
  private readonly agents = new Set<string>();
  private readonly queue: Waiter[] = [];
  private combatStreak = 0;
  constructor(
    private readonly concurrency = 4,
    private readonly maxPending = 32,
    private readonly queueTimeoutMs = 1000
  ) {
    if (
      !Number.isInteger(concurrency) ||
      concurrency < 1 ||
      !Number.isInteger(maxPending) ||
      maxPending < 1 ||
      !Number.isFinite(queueTimeoutMs) ||
      queueTimeoutMs < 1
    )
      throw new Error("INVALID_DECISION_SCHEDULER");
  }
  acquire(signal: AbortSignal, context?: DecisionContext): Promise<() => void> {
    if (signal.aborted) return Promise.reject(new Error("CANCELLED"));
    const deadline = Math.min(
      context?.deadline ?? Infinity,
      Date.now() + this.queueTimeoutMs
    );
    if (!Number.isFinite(deadline) || deadline <= Date.now())
      return Promise.reject(new Error("JEV_STALE"));
    const previous =
      context && this.queue.find((w) => w.context?.agentId === context.agentId);
    if (previous) this.remove(previous, "JEV_SUPERSEDED");
    if (this.queue.length >= this.maxPending)
      return Promise.reject(new Error("JEV_CAPACITY"));
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        context,
        deadline,
        signal,
        resolve,
        reject,
        cleanup: () => {},
      };
      const cancel = () => {
        this.remove(waiter, "CANCELLED");
        this.drain();
      };
      const timer = setTimeout(
        () => {
          this.remove(waiter, "JEV_STALE");
          this.drain();
        },
        Math.max(0, deadline - Date.now())
      );
      waiter.cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.queue.push(waiter);
      this.drain();
    });
  }
  private remove(waiter: Waiter, reason: string) {
    const index = this.queue.indexOf(waiter);
    if (index < 0) return;
    this.queue.splice(index, 1);
    waiter.cleanup();
    waiter.reject(new Error(reason));
  }
  private drain() {
    for (let index = this.queue.length - 1; index >= 0; index--) {
      const waiter = this.queue[index]!;
      if (waiter.signal.aborted) this.remove(waiter, "CANCELLED");
      else if (waiter.deadline <= Date.now()) this.remove(waiter, "JEV_STALE");
    }
    while (this.active < this.concurrency) {
      const available = this.queue.filter(
        (w) => !w.context || !this.agents.has(w.context.agentId)
      );
      const combat = available.find((w) => w.context?.priority === "combat");
      const routine = available.find((w) => w.context?.priority !== "combat");
      const next =
        this.combatStreak >= 3 ? (routine ?? combat) : (combat ?? routine);
      if (!next) break;
      this.queue.splice(this.queue.indexOf(next), 1);
      next.cleanup();
      this.active++;
      if (next.context) this.agents.add(next.context.agentId);
      this.combatStreak =
        next.context?.priority === "combat" ? this.combatStreak + 1 : 0;
      let released = false;
      next.resolve(() => {
        if (released) return;
        released = true;
        this.active--;
        if (next.context) this.agents.delete(next.context.agentId);
        this.drain();
      });
    }
  }
}
