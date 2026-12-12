interface Work<T> {
  controller: AbortController;
  result: Promise<T>;
  subscribers: number;
}

/** Share only concurrent work. Subscribers cancel independently. The last
 * cancellation drains cleanup before returning and closes admission at once. */
export class SharedWork<T> {
  private readonly pending = new WeakMap<object, Map<string, Work<T>>>();
  async join(
    scope: object,
    key: string,
    signal: AbortSignal | undefined,
    start: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    signal?.throwIfAborted();
    let jobs = this.pending.get(scope);
    if (!jobs) this.pending.set(scope, (jobs = new Map()));
    let work = jobs.get(key);
    if (!work) {
      const controller = new AbortController();
      const result = start(controller.signal);
      const created = { controller, result, subscribers: 0 };
      jobs.set(key, created);
      work = created;
      const clear = () => {
        if (jobs.get(key) === created) jobs.delete(key);
      };
      void result.then(clear, clear);
    }
    const shared = work;
    shared.subscribers++;
    return new Promise<T>((resolve, reject) => {
      let active = true;
      const release = () => {
        if (!active) return false;
        active = false;
        signal?.removeEventListener("abort", cancel);
        shared.subscribers--;
        return true;
      };
      const cancel = () => {
        if (!release()) return;
        if (!shared.subscribers) {
          if (jobs.get(key) === shared) jobs.delete(key);
          shared.controller.abort(signal?.reason);
          const drained = () => reject(signal?.reason);
          void shared.result.then(drained, drained);
        } else reject(signal?.reason);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      void shared.result.then(
        (value) => {
          if (release()) resolve(value);
        },
        (error) => {
          if (release()) reject(error);
        }
      );
    });
  }
}
