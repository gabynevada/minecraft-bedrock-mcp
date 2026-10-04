/** FIFO admission for synchronous native work. Waiting callers reserve their
 * position across ticks; missing callers expire so cancellation cannot wedge
 * the queue. Entries are objects, avoiding collisions between registrations. */
export class FairTickBudget {
    constructor(capacity) {
        this.capacity = capacity;
        this.tick = -Infinity;
        this.used = 0;
        this.waiting = new Map();
        if (!Number.isInteger(capacity) || capacity < 1)
            throw new Error("INVALID_WORK_CAPACITY");
    }
    cancel(owner) {
        this.waiting.delete(owner);
    }
    take(owner, tick) {
        if (tick < this.tick)
            this.waiting.clear();
        if (tick !== this.tick) {
            this.tick = tick;
            this.used = 0;
            for (const [key, seen] of this.waiting)
                if (tick - seen > 2)
                    this.waiting.delete(key);
        }
        this.waiting.set(owner, tick);
        const remaining = this.capacity - this.used;
        if (remaining <= 0)
            return false;
        // Reserve capacity for earlier callers even when iteration order is fixed.
        let position = 0;
        for (const key of this.waiting.keys()) {
            if (key === owner)
                break;
            position++;
        }
        if (position >= remaining)
            return false;
        this.waiting.delete(owner);
        this.used++;
        return true;
    }
}
