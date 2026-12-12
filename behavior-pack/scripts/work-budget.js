/** Cooperative budget shared by ordinary bridge handlers. Native calls are
 * atomic; check between work units so one slow call cannot start more work
 * in the same tick after exhausting the allowance. */
// Reserve roughly half a nominal 50 ms tick for the game and other pack work.
// A work unit/native call may overshoot; this is cooperative, not preemption.
export const WORK_LIMITS = { tickBudgetMs: 24, stepsPerTick: 512 };
export class WorkBudget {
    get yields() {
        return this.pauses;
    }
    constructor(currentTick, now, nextTick, limits = WORK_LIMITS) {
        this.currentTick = currentTick;
        this.now = now;
        this.nextTick = nextTick;
        this.limits = limits;
        this.tick = -1;
        this.started = 0;
        this.steps = 0;
        this.pauses = 0;
    }
    /** Check before a work unit. Fast path allocates no promises/microtasks. */
    checkpoint() {
        const tick = this.currentTick();
        const now = this.now();
        if (tick !== this.tick) {
            this.tick = tick;
            this.started = now;
            this.steps = 0;
        }
        if (this.steps >= this.limits.stepsPerTick ||
            (this.steps > 0 && now - this.started >= this.limits.tickBudgetMs)) {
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
