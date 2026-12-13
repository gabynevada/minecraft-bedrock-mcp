import type { Decision } from "../jev.js";
import type { Frame } from "./transport.js";

type Observation = { frame: Frame; deadline: number };
// Overlap one safety recheck with typical Jev response times. Space further
// reads out for slow decisions, with only one in flight at a time.
const firstPollMs = 75;
const pollIntervalMs = 150;

/**
 * Only the caller reads the world. Once a poll starts, drain it before
 * examining any concurrent decision (including a timeout). A late provider
 * answer can never resume this loop or dispatch a command on its own.
 */
export async function decideWhileWatching(
  signal: AbortSignal,
  deadline: number,
  choose: (signal: AbortSignal) => Promise<Decision>,
  poll?: () => Promise<{ observation: Observation; urgent: boolean }>
): Promise<
  { answer: Decision; recheck?: Observation } | { urgent: Observation }
> {
  if (signal.aborted) throw new Error("CANCELLED");
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("JEV_STALE");
  const request = new AbortController();
  const cancel = () => request.abort();
  const cancelled = new Promise<undefined>((resolve) => {
    request.signal.addEventListener("abort", () => resolve(undefined), {
      once: true,
    });
  });
  signal.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(cancel, remaining);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let delay = firstPollMs;
  try {
    const decision = choose(request.signal).finally(() => {
      settled = true;
    });
    for (;;) {
      const waits: Promise<Decision | undefined>[] = [decision, cancelled];
      if (poll)
        waits.push(
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), delay);
          })
        );
      const answer = await Promise.race(waits);
      if (signal.aborted) throw new Error("CANCELLED");
      if (request.signal.aborted || Date.now() >= deadline)
        throw new Error("JEV_STALE");
      if (answer) return { answer };
      if (!poll) throw new Error("INVALID_DECISION");
      const { observation, urgent } = await poll();
      delay = pollIntervalMs;
      if (urgent) return { urgent: observation };
      // Only reuse a read that finished after the answer arrived. A prior
      // sample cannot validate a decision that was still pending at that time.
      if (settled && !request.signal.aborted && Date.now() < deadline)
        return { answer: await decision, recheck: observation };
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
    if (!settled) cancel();
  }
}
