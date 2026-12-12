import { expect, test, spyOn } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import {
  readBatches,
  readAdmissionSnapshot,
  withScanCapacity,
} from "../src/utils/bounded-reads.js";

const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("reads use at most four in flight and await each window", async () => {
  const completions: Array<() => void> = [];
  const started: number[] = [];
  let active = 0,
    maxActive = 0;
  const run = readBatches(
    Array.from({ length: 10 }, (_, i) => i),
    1,
    async ([i]) => {
      started.push(i!);
      maxActive = Math.max(maxActive, ++active);
      await new Promise<void>((resolve) => completions.push(resolve));
      active--;
      return true;
    }
  );
  await turn();
  expect(started).toEqual([0, 1, 2, 3]);
  completions.pop()!();
  await turn();
  expect(started).toHaveLength(4);
  for (const complete of completions.splice(0)) complete();
  await turn();
  expect(started).toHaveLength(8);
  for (const complete of completions.splice(0)) complete();
  await turn();
  expect(started).toHaveLength(10);
  for (const complete of completions.splice(0)) complete();
  await run;
  expect(maxActive).toBe(4);
  expect(active).toBe(0);
});

test("a failed read drains siblings and stops later windows", async () => {
  const finished: number[] = [];
  await readBatches([0, 1, 2, 3, 4, 5], 1, async ([i]) => {
    if (i === 0) return false;
    await turn();
    finished.push(i!);
    return true;
  });
  expect(finished.sort((a, b) => a - b)).toEqual([1, 2, 3]);
});

test("a thrown error is propagated only after sibling reads finish", async () => {
  const finished: number[] = [];
  const run = readBatches([0, 1, 2, 3, 4], 1, ([i]) => {
    if (i === 0) throw new Error("failed read");
    return turn().then(() => {
      finished.push(i!);
      return true;
    });
  });
  await expect(run).rejects.toThrow("failed read");
  expect(finished.sort((a, b) => a - b)).toEqual([1, 2, 3]);
});

test("cancellation drains in-flight reads before releasing the caller", async () => {
  const controller = new AbortController();
  const completions: Array<() => void> = [];
  let finished = 0;
  const run = agentContext.run(
    {
      controllerKey: "read-test",
      agentId: "read-test",
      initialized: true,
      closed: false,
      signal: controller.signal,
    },
    () =>
      readBatches([0, 1, 2, 3, 4], 1, async () => {
        await new Promise<void>((resolve) => completions.push(resolve));
        finished++;
        return true;
      })
  );
  let settled = false;
  void run.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  await turn();
  controller.abort(new Error("cancelled read"));
  await turn();
  expect(settled).toBe(false);
  for (const complete of completions) complete();
  await expect(run).rejects.toThrow("cancelled read");
  expect(finished).toBe(4);
});

function controllerRun<T>(
  name: string,
  work: () => T,
  signal?: AbortSignal
): T {
  return agentContext.run(
    {
      controllerKey: name,
      agentId: name,
      initialized: true,
      closed: false,
      signal,
    },
    work
  );
}

test("weighted admission is shared by world while other worlds stay independent", async () => {
  const world = {};
  const releases: Array<() => void> = [];
  let active = 0,
    maximum = 0,
    independent = false;
  const work = () =>
    readBatches(
      [0, 1, 2, 3],
      1,
      async () => {
        active += 4;
        maximum = Math.max(maximum, active);
        await new Promise<void>((resolve) => releases.push(resolve));
        active -= 4;
        return true;
      },
      { scope: world, cost: () => 4 }
    );
  const first = controllerRun("one", work);
  const second = controllerRun("two", work);
  await turn();
  expect(active).toBe(8);
  await readBatches(
    [0],
    1,
    async () => {
      independent = true;
      return true;
    },
    { scope: {} }
  );
  expect(independent).toBe(true);
  for (let i = 0; i < 4; i++) {
    for (const release of releases.splice(0)) release();
    await turn();
  }
  await Promise.all([first, second]);
  expect(maximum).toBe(8);
  expect(active).toBe(0);
});

test("queued owners rotate and cancellation removes waiting admissions", async () => {
  const world = {};
  const completions: Array<() => void> = [];
  const started: string[] = [];
  const work = (name: string, signal?: AbortSignal) =>
    controllerRun(
      name,
      () =>
        readBatches(
          [0, 1, 2, 3],
          1,
          async () => {
            started.push(name);
            await new Promise<void>((resolve) => completions.push(resolve));
            return true;
          },
          { scope: world, cost: () => 8 }
        ),
      signal
    );
  const first = work("one");
  const cancelled = new AbortController();
  const added = spyOn(cancelled.signal, "addEventListener");
  const removed = spyOn(cancelled.signal, "removeEventListener");
  const second = work("cancelled", cancelled.signal);
  const secondResult = second.then(
    () => "unexpected",
    () => "cancelled"
  );
  const third = work("three");
  await turn();
  expect(started).toEqual(["one"]);
  cancelled.abort(new Error("cancel queued"));
  expect(await secondResult).toBe("cancelled");
  expect(added.mock.calls.length).toBe(4);
  expect(removed.mock.calls.length).toBe(added.mock.calls.length);
  added.mockRestore();
  removed.mockRestore();
  completions.shift()!();
  await turn();
  completions.shift()!();
  await turn();
  expect(started).toEqual(["one", "one", "three"]);
  for (let i = 0; i < 6; i++) {
    for (const complete of completions.splice(0)) complete();
    await turn();
  }
  await Promise.all([first, third]);
  expect(started.filter((name) => name === "one")).toHaveLength(4);
  expect(started.filter((name) => name === "three")).toHaveLength(4);
  // A cancelled queue must not retain capacity after all active work drains.
  await readBatches([0], 1, async () => true, { scope: world, cost: () => 8 });
});

test("invalid batch sizes fail instead of leaving an infinite read loop", async () => {
  await expect(readBatches([1], 0, async () => true)).rejects.toThrow(
    "positive integer"
  );
});

test("four standard view batches fit globally without multiplying by callers", async () => {
  const world = {};
  const completions: Array<() => void> = [];
  let active = 0,
    maximum = 0;
  const work = () =>
    readBatches(
      [3840, 3840, 3840, 3840],
      1,
      async () => {
        maximum = Math.max(maximum, ++active);
        await new Promise<void>((resolve) => completions.push(resolve));
        active--;
        return true;
      },
      { scope: world, cost: ([rays = 0]) => Math.ceil(rays / 2048) }
    );
  const first = controllerRun("view-one", work);
  const second = controllerRun("view-two", work);
  await turn();
  expect(active).toBe(4);
  for (const complete of completions.splice(0)) complete();
  await turn();
  expect(active).toBe(4);
  for (const complete of completions.splice(0)) complete();
  await Promise.all([first, second]);
  expect(maximum).toBe(4);
  expect(active).toBe(0);
});

test("rolling reads refill free slots, stop at failure and drain outstanding siblings", async () => {
  const world = {};
  const completions: Array<(ok: boolean) => void> = [];
  const started: number[] = [];
  let settled = false;
  const run = readBatches(
    [0, 1, 2, 3, 4, 5, 6, 7],
    1,
    async ([i]) => {
      started.push(i!);
      return new Promise<boolean>((resolve) => completions.push(resolve));
    },
    { scope: world, rolling: true }
  ).then(() => {
    settled = true;
  });
  await turn();
  expect(started).toEqual([0, 1, 2, 3]);
  completions.shift()!(true);
  await turn();
  expect(started).toEqual([0, 1, 2, 3, 4]);
  completions.shift()!(false);
  await turn();
  expect(settled).toBe(false);
  for (const complete of completions) complete(true);
  await run;
  expect(started).toEqual([0, 1, 2, 3, 4]);
  expect(readAdmissionSnapshot(world).permits).toMatchObject({
    inUse: 0,
    waiting: 0,
  });
});

test("rolling reads skip waiting work after a thrown error and release permits", async () => {
  const scope = {};
  const started: number[] = [];
  await expect(
    readBatches(
      [0, 1, 2, 3, 4],
      1,
      async ([i]) => {
        started.push(i!);
        throw new Error("bad slice");
      },
      { scope, cost: () => 8, rolling: true }
    )
  ).rejects.toThrow("bad slice");
  expect(started).toEqual([0]);
  expect(readAdmissionSnapshot(scope).permits).toMatchObject({
    inUse: 0,
    waiting: 0,
  });
});

test("admission telemetry is bounded, anonymous and measures waits before enqueue", async () => {
  const scope = {};
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const run = controllerRun("private-controller-key", () =>
    readBatches(
      Array.from({ length: 300 }, (_, i) => i),
      1,
      async ([i]) => {
        if (i === 0) await blocked;
        return true;
      },
      { scope, cost: () => 8 }
    )
  );
  await turn();
  const pending = readAdmissionSnapshot(scope);
  expect(pending.permits).toMatchObject({ capacity: 8, inUse: 8, waiting: 3 });
  expect(JSON.stringify(pending)).not.toContain("private-controller-key");
  release();
  await run;
  const done = readAdmissionSnapshot(scope);
  expect(done.permits.waitMs).toMatchObject({ count: 300, recentSamples: 256 });
  expect(done.permits.waitMs.max).toBeGreaterThan(0);
});

test("aborting just after cell admission or throwing in a scan releases capacity", async () => {
  const world = {};
  const abort = new AbortController();
  let invoked = false;
  const run = controllerRun(
    "cancel",
    () =>
      withScanCapacity(world, 32768, async () => {
        invoked = true;
      }),
    abort.signal
  );
  abort.abort(new Error("cancelled scan"));
  await expect(run).rejects.toThrow("cancelled scan");
  expect(invoked).toBe(false);
  await expect(
    withScanCapacity(world, 32768, async () => {
      throw new Error("failed scan");
    })
  ).rejects.toThrow("failed scan");
  expect(readAdmissionSnapshot(world).largeScans.inUse).toBe(0);
});
