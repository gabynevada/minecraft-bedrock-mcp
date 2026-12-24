/** One gate per run. Only the controller can acknowledge a safe stopping point.
 * The wall-clock deadline and already spent budgets survive a pause. */
export class RunPause {
  private interrupt = new AbortController();
  private request: ReturnType<typeof pauseRequest> | undefined;
  private finished = false;

  get requested() {
    return this.request !== undefined;
  }

  get signal() {
    return this.interrupt.signal;
  }

  pause(): Promise<void> {
    if (this.finished) return Promise.resolve();
    const request = (this.request ??= pauseRequest());
    // The run may still be on its way to a stop that was resumed already.
    if (!request.waiting) request.resume = Promise.withResolvers();
    this.interrupt.abort();
    return request.paused.promise;
  }

  resume(): void {
    const request = this.request;
    if (!request) return;
    request.resume.resolve();
    if (request.waiting) this.reset();
  }

  private reset() {
    this.request = undefined;
    this.interrupt = new AbortController();
  }

  /** Called between actions, after receipts and journal updates have drained. */
  async wait(stop: AbortSignal): Promise<void> {
    const request = this.request;
    if (!request) return;
    request.waiting = true;
    request.paused.resolve();
    const wake = () => request.resume.resolve();
    stop.addEventListener("abort", wake, { once: true });
    if (stop.aborted) wake();
    await request.resume.promise;
    stop.removeEventListener("abort", wake);
    if (this.request === request) this.reset();
  }

  finish(): void {
    this.finished = true;
    this.request?.paused.resolve();
    this.request?.resume.resolve();
    this.request = undefined;
  }
}

function pauseRequest() {
  return {
    paused: Promise.withResolvers<void>(),
    resume: Promise.withResolvers<void>(),
    waiting: false,
  };
}
