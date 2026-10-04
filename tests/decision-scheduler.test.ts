import { expect, test } from "bun:test";
import { DecisionScheduler } from "../src/controller/decision-scheduler.js";
import { JevDecisionProvider } from "../src/controller/jev.js";

const signal = () => new AbortController().signal;
const response = () =>
  Response.json({
    model: "fixture",
    usage: { input_tokens: 1 },
    answers: {
      action: {
        type: "choice",
        choice: "go",
        confidence: 1,
        probabilities: { go: 1 },
      },
    },
  });
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("sixteen Jev callers drain at four concurrent requests without capacity retries", async () => {
  let active = 0,
    peak = 0,
    requests = 0;
  const finish: Array<() => void> = [];
  const provider = new JevDecisionProvider({
    apiKey: "fixture",
    fetch: (async () => {
      requests++;
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => finish.push(resolve));
      active--;
      return response();
    }) as unknown as typeof fetch,
  });
  const all = Promise.all(
    Array.from({ length: 16 }, (_, i) =>
      provider.choose({}, { go: "go" }, signal(), { agentId: `a${i}` })
    )
  );
  await turn();
  expect(requests).toBe(4);
  for (let batch = 0; batch < 4; batch++) {
    finish.splice(0).forEach((resolve) => resolve());
    await turn();
  }
  expect((await all).length).toBe(16);
  expect(peak).toBe(4);
  expect(requests).toBe(16);
});

test("combat priority admits a waiting routine request after three combat requests", async () => {
  const scheduler = new DecisionScheduler(1);
  let release = await scheduler.acquire(signal());
  const order: string[] = [];
  const enqueue = (id: string, priority: "routine" | "combat") =>
    scheduler.acquire(signal(), { agentId: id, priority }).then((done) => {
      order.push(id);
      release = done;
    });
  const requests = [
    enqueue("routine", "routine"),
    ...[1, 2, 3, 4].map((i) => enqueue(`combat${i}`, "combat")),
  ];
  for (let i = 0; i < 5; i++) {
    release();
    await turn();
  }
  await Promise.all(requests);
  release();
  expect(order).toEqual([
    "combat1",
    "combat2",
    "combat3",
    "routine",
    "combat4",
  ]);
});

test("new observations replace pending same-agent work and serialize with active work", async () => {
  const scheduler = new DecisionScheduler(2);
  const first = await scheduler.acquire(signal(), { agentId: "a" });
  const stale = scheduler.acquire(signal(), { agentId: "a" });
  const rejected = stale.catch((e: unknown) => e);
  let started = false;
  const latest = scheduler
    .acquire(signal(), { agentId: "a" })
    .then((release) => {
      started = true;
      return release;
    });
  expect(await rejected).toMatchObject({ message: "JEV_SUPERSEDED" });
  expect(started).toBe(false);
  first();
  (await latest)();
  expect(started).toBe(true);
});

test("abort and deadline expiry remove waiters without consuming capacity", async () => {
  const scheduler = new DecisionScheduler(1);
  const release = await scheduler.acquire(signal());
  const abort = new AbortController();
  const cancelled = scheduler.acquire(abort.signal);
  const cancelledCheck = cancelled.catch((e: unknown) => e);
  abort.abort();
  expect(await cancelledCheck).toMatchObject({ message: "CANCELLED" });
  await expect(
    scheduler.acquire(signal(), {
      agentId: "expired",
      deadline: Date.now() - 1,
    })
  ).rejects.toThrow("JEV_STALE");
  await expect(
    scheduler.acquire(signal(), {
      agentId: "expires",
      deadline: Date.now() + 15,
    })
  ).rejects.toThrow("JEV_STALE");
  release();
  const next = await scheduler.acquire(signal());
  next();
  next(); // Release is idempotent.
});

test("pending bounds and queue timeouts prevent unbounded work", async () => {
  const scheduler = new DecisionScheduler(1, 1, 15);
  const release = await scheduler.acquire(signal());
  const expires = scheduler.acquire(signal()).catch((e: unknown) => e);
  await expect(scheduler.acquire(signal())).rejects.toThrow("JEV_CAPACITY");
  expect(await expires).toMatchObject({ message: "JEV_STALE" });
  release();
});

test("aborting an active Jev request releases the next queued caller", async () => {
  let requests = 0;
  const provider = new JevDecisionProvider({
    apiKey: "fixture",
    concurrency: 1,
    fetch: (async (_url: unknown, init?: RequestInit) => {
      requests++;
      if (requests === 1)
        await new Promise((_resolve, reject) =>
          init!.signal!.addEventListener(
            "abort",
            () => reject(new Error("fetch aborted")),
            { once: true }
          )
        );
      return response();
    }) as unknown as typeof fetch,
  });
  const abort = new AbortController();
  const first = provider
    .choose({}, { go: "go" }, abort.signal, { agentId: "a" })
    .catch((e: unknown) => e);
  await turn();
  const second = provider.choose({}, { go: "go" }, signal(), { agentId: "b" });
  abort.abort();
  expect(await first).toMatchObject({ message: "CANCELLED" });
  expect((await second).choice).toBe("go");
  expect(requests).toBe(2);
});

test("inference timeout releases capacity and stale late responses are discarded", async () => {
  const provider = new JevDecisionProvider({
    apiKey: "fixture",
    concurrency: 1,
    fetch: (async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return response();
    }) as unknown as typeof fetch,
  });
  await expect(
    provider.choose({}, { go: "go" }, signal(), {
      agentId: "a",
      deadline: Date.now() + 10,
    })
  ).rejects.toThrow("JEV_STALE");
  expect(
    (await provider.choose({}, { go: "go" }, signal(), { agentId: "b" })).choice
  ).toBe("go");
});

test("already cancelled requests never reach fetch", async () => {
  let requests = 0;
  const provider = new JevDecisionProvider({
    apiKey: "fixture",
    fetch: (async () => {
      requests++;
      return response();
    }) as unknown as typeof fetch,
  });
  const abort = new AbortController();
  abort.abort();
  await expect(provider.choose({}, { go: "go" }, abort.signal)).rejects.toThrow(
    "CANCELLED"
  );
  expect(requests).toBe(0);
});

test("an inference timeout releases its slot for queued work", async () => {
  let calls = 0;
  const provider = new JevDecisionProvider({
    apiKey: "fixture",
    concurrency: 1,
    timeoutMs: 100,
    fetch: (async (_url: unknown, init?: RequestInit) => {
      if (++calls === 1)
        await new Promise((_resolve, reject) =>
          init!.signal!.addEventListener(
            "abort",
            () => reject(new Error("timed out")),
            { once: true }
          )
        );
      return response();
    }) as unknown as typeof fetch,
  });
  const first = provider
    .choose({}, { go: "go" }, signal())
    .catch((e: unknown) => e);
  const second = provider.choose({}, { go: "go" }, signal());
  expect(await first).toMatchObject({ message: "JEV_UNAVAILABLE" });
  expect((await second).choice).toBe("go");
  expect(calls).toBe(2);
});
