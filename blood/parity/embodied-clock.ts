/**
 * A clock for whole runs of the embodied agent that needs no time to pass. `embodied.ts` bundles the
 * controller with this in place of `node:timers/promises`, and with `embodied-files.ts` in place of
 * `node:fs/promises`.
 */
interface Timer {
  at: number;
  order: number;
  ring: () => void;
}

/** What a run replaces, and where it is found. */
const REPLACED = [
  [Date, "now"],
  [performance, "now"],
  [globalThis, "setTimeout"],
  [globalThis, "clearTimeout"],
  [AbortSignal, "timeout"],
] as const;
const nextImmediate = globalThis.setImmediate;

export class VirtualClock {
  private timers: Timer[] = [];
  private order = 0;
  /** `base` is what the wall clock shows at zero on the steady one. Both have fractions. */
  constructor(
    private readonly base: number,
    public now: number
  ) {}

  after(ms: number, ring: () => void): Timer {
    const timer = { at: this.now + ms, order: this.order++, ring };
    this.timers.push(timer);
    return timer;
  }
  drop(timer: unknown): void {
    this.timers = this.timers.filter((t) => t !== timer);
  }
  wall(): number {
    return Math.floor(this.base + this.now);
  }
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.after(ms, resolve));
  }

  /** Runs something under this clock until it is over. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const real = REPLACED.map(([owner, name]) =>
      Object.getOwnPropertyDescriptor(owner, name)
    );
    Date.now = () => this.wall();
    performance.now = () => this.now;
    globalThis.setTimeout = ((ring: () => void, ms = 0) =>
      this.after(ms, ring)) as unknown as typeof globalThis.setTimeout;
    globalThis.clearTimeout = ((timer: unknown) =>
      this.drop(timer)) as typeof clearTimeout;
    AbortSignal.timeout = (ms) => {
      const abort = new AbortController();
      this.after(ms, () => abort.abort());
      return abort.signal;
    };
    active.clock = this;
    try {
      let end: { value: T } | { error: unknown } | undefined;
      work().then(
        (value) => (end = { value }),
        (error: unknown) => (end = { error })
      );
      for (;;) {
        // Everything that can go on without time does so before a real immediate comes.
        await new Promise((resolve) => nextImmediate(resolve));
        if (end) break;
        let next: Timer | undefined;
        for (const t of this.timers)
          if (
            !next ||
            t.at < next.at ||
            (t.at === next.at && t.order < next.order)
          )
            next = t;
        if (!next) throw new Error("The run waits for nothing");
        this.drop(next);
        this.now = next.at;
        next.ring();
      }
      if ("error" in end) throw end.error;
      return end.value;
    } finally {
      active.clock = undefined;
      for (const [i, [owner, name]] of REPLACED.entries())
        if (real[i]) Object.defineProperty(owner, name, real[i]);
        else delete (owner as unknown as Record<string, unknown>)[name];
    }
  }
}

const active: { clock: VirtualClock | undefined } = { clock: undefined };

/** Stands in for the function of the same name in `node:timers/promises`. */
export function setTimeout(
  ms: number,
  value?: unknown,
  options?: { signal?: AbortSignal }
): Promise<unknown> {
  const { clock } = active;
  if (!clock) throw new Error("No clock is running");
  return new Promise((resolve, reject) => {
    const timer = clock.after(ms, () => {
      options?.signal?.removeEventListener("abort", stop);
      resolve(value);
    });
    const stop = () => {
      clock.drop(timer);
      reject(new Error("The operation was aborted"));
    };
    if (options?.signal?.aborted) stop();
    else options?.signal?.addEventListener("abort", stop, { once: true });
  });
}
