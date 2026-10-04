import { expect, test } from "bun:test";
import { runTaskBatch } from "../behavior-pack/src/task-results.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("a completed short task is posted while a later long task is running", async () => {
  const long = deferred<string>();
  const started = deferred<void>();
  const posted: string[][] = [];
  const run = runTaskBatch(
    ["short", "long"],
    async (task) => {
      if (task === "long") {
        started.resolve();
        return long.promise;
      }
      return task;
    },
    async (results) => {
      posted.push(results);
    },
    () => 0,
    (t) => t === "long"
  );
  await started.promise;
  expect(posted).toEqual([["short"]]);
  long.resolve("long");
  await run;
  expect(posted).toEqual([["short"], ["long"]]);
});

test("slow result delivery uses one POST at a time and drains all results", async () => {
  const firstPost = deferred<void>();
  const executed = deferred<void>();
  const posted: number[][] = [];
  let active = 0,
    maxActive = 0;
  const run = runTaskBatch(
    Array.from({ length: 20 }, (_, i) => i),
    async (task) => {
      if (task === 19) executed.resolve();
      return task;
    },
    async (results) => {
      active++;
      maxActive = Math.max(maxActive, active);
      posted.push(results);
      if (posted.length === 1) await firstPost.promise;
      active--;
    },
    () => 0,
    (task) => task === 4
  );
  await executed.promise;
  expect(posted).toEqual([[0, 1, 2, 3]]);
  firstPost.resolve();
  await run;
  expect(maxActive).toBe(1);
  expect(posted.flat()).toEqual(Array.from({ length: 20 }, (_, i) => i));
});

test("a failed POST is surfaced without replaying mutations", async () => {
  const executed: number[] = [];
  await expect(
    runTaskBatch(
      [1, 2, 3],
      async (task) => {
        executed.push(task);
        return task;
      },
      async () => {
        throw new Error("offline");
      },
      () => 0,
      () => true
    )
  ).rejects.toThrow("offline");
  expect(new Set(executed).size).toBe(executed.length);
});

test("a later handler exception still posts earlier buffered results", async () => {
  const posted: number[][] = [];
  await expect(
    runTaskBatch(
      [1, 2],
      async (task) => {
        if (task === 2) throw new Error("handler failed");
        return task;
      },
      async (results) => {
        posted.push(results);
      },
      () => 0,
      () => false
    )
  ).rejects.toThrow("handler failed");
  expect(posted).toEqual([[1]]);
});
