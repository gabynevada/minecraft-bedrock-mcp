/** Cooperative budget shared by ordinary bridge handlers. Native calls are
 * atomic; check between work units so one slow call cannot start more work
 * in the same tick after exhausting the allowance. */
// Reserve roughly half a nominal 50 ms tick for the game and other pack work.
// A work unit/native call may overshoot; this is cooperative, not preemption.
export const WORK_LIMITS = { tickBudgetMs: 24, stepsPerTick: 512 } as const;

export class WorkBudget {
  private tick = -1;
  private started = 0;
  private steps = 0;
  private pauses = 0;
  get yields() {
    return this.pauses;
  }

  constructor(
    private readonly currentTick: () => number,
    private readonly now: () => number,
    private readonly nextTick: () => Promise<void>,
    private readonly limits: {
      tickBudgetMs: number;
      stepsPerTick: number;
    } = WORK_LIMITS
  ) {}

  /** Check before a work unit. Fast path allocates no promises/microtasks. */
  checkpoint(): Promise<void> | undefined {
    const tick = this.currentTick();
    const now = this.now();
    if (tick !== this.tick) {
      this.tick = tick;
      this.started = now;
      this.steps = 0;
    }
    if (
      this.steps >= this.limits.stepsPerTick ||
      (this.steps > 0 && now - this.started >= this.limits.tickBudgetMs)
    ) {
      this.pauses++;
      return this.nextTick().then(() => {
        this.tick = this.currentTick();
        this.started = this.now();
        this.steps = 1;
      });
    }
    this.steps++;
    return undefined;
  }
}
