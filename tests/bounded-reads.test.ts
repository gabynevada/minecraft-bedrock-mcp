import { expect, test } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import { readBatches } from "../src/utils/bounded-reads.js";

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
