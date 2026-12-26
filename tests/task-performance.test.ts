import { DispatchBudget } from "../src/transport/work-policy.js";
import { expect, test } from "bun:test";
import type { Task } from "../src/transport/pack-bridge.js";
import {
  taskWorkUnits,
  takeTasks,
  readCost,
  TaskPerformance,
} from "../src/transport/task-performance.js";

const read = (id: string, expensive = false): Task => ({
  type: "blockQueryOp",
  id,
  op: expensive ? "scan" : "get",
  x: 0,
  y: 0,
  z: 0,
});

test("short reads pass expensive reads but never cross a mutation", () => {
  const queue: Task[] = [
    read("long", true),
    read("short"),
    { type: "cmd", id: "write", cmd: "setblock 0 0 0 stone" },
    read("long2", true),
    read("short2"),
  ];
  expect(takeTasks(queue, () => 0, 100).map((t) => t.id)).toEqual([
    "short",
    "long",
    "write",
    "short2",
    "long2",
  ]);
  expect(queue).toEqual([]);
});

test("aged reads take FIFO priority and selection respects its cap", () => {
  const queue = [read("old", true), read("young"), read("other", true)];
  expect(
    takeTasks(queue, (id) => (id === "old" ? 0 : 1100), 1200, 1).map(
      (t) => t.id
    )
  ).toEqual(["old"]);
  expect(queue.map((t) => t.id)).toEqual(["young", "other"]);
});

test("unselected reads remain before following mutations", () => {
  const queue: Task[] = [
    read("long", true),
    read("short"),
    { type: "cmd", id: "write", cmd: "time set day" },
  ];
  expect(takeTasks(queue, () => 0, 100, 1).map((t) => t.id)).toEqual(["short"]);
  expect(queue.map((t) => t.id)).toEqual(["long", "write"]);
});

test("performance samples are bounded while counts and totals accumulate", () => {
  const metrics = new TaskPerformance();
  for (let i = 1; i <= 300; i++)
    metrics.record(read("x"), {
      outcome: "completed",
      bytes: 10,
      queueMs: i,
      roundTripMs: i + 1,
      executionMs: 3,
    });
  metrics.record(read("x"), {
    outcome: "cancelled",
    bytes: 5,
    queueMs: 2,
    roundTripMs: 2,
  });
  metrics.ticks([50, 50, 80, NaN]);
  const snapshot = metrics.snapshot();
  const stats = snapshot.tasks["blockQueryOp.get"]!;
  expect(stats.completed).toBe(300);
  expect(stats.cancelled).toBe(1);
  expect(stats.inputBytes).toBe(3005);
  expect(stats.queueMs.recentSamples).toBe(256);
  expect(stats.executionMs.count).toBe(300);
  expect(snapshot.tickIntervalsMs.count).toBe(3);
  expect(snapshot.tickIntervalsOver75Ms).toBe(1);
});

test("dispatch work budget leaves a mutation behind unfinished read segments", () => {
  const queue: Task[] = [
    ...Array.from({ length: 6 }, (_, i) => read(`read${i}`, true)),
    { type: "cmd", id: "write", cmd: "time set day" },
    read("later"),
  ];
  expect(
    takeTasks(queue, () => 0, 100, 20, { budget: 40 }).map((t) => t.id)
  ).toEqual(["read0", "read1", "read2", "read3"]);
  expect(queue.map((t) => t.id)).toEqual(["read4", "read5", "write", "later"]);
});

test("controller turns persist across polls and remain inside mutation barriers", () => {
  const queue: Task[] = [
    read("a1", true),
    read("a2", true),
    read("b1", true),
    { type: "cmd", id: "write", cmd: "time set day" },
    read("c1"),
  ];
  const state = {};
  const options = { state, ownerOf: (id: string) => id[0]!, budget: 10 };
  expect(takeTasks(queue, () => 0, 100, 20, options).map((t) => t.id)).toEqual([
    "a1",
  ]);
  expect(takeTasks(queue, () => 0, 100, 20, options).map((t) => t.id)).toEqual([
    "b1",
  ]);
  expect(takeTasks(queue, () => 0, 100, 20, options).map((t) => t.id)).toEqual([
    "a2",
  ]);
  expect(takeTasks(queue, () => 0, 100, 1, options).map((t) => t.id)).toEqual([
    "write",
  ]);
  expect(queue.map((t) => t.id)).toEqual(["c1"]);
});

test("region reads are charged by cells and oversized reads still progress", () => {
  const region: Task = {
    type: "blockQueryOp",
    id: "region",
    op: "scan_region",
    count: 2048,
  };
  const queue = [region, read("small", true)];
  expect(
    takeTasks(queue, () => 0, 1200, 20, { budget: 40 }).map((t) => t.id)
  ).toEqual(["region"]);
  const large: Task = { ...region, id: "oversized", count: 8192 };
  expect(takeTasks([large], () => 0, 1200)).toEqual([large]);
  const metrics = new TaskPerformance();
  metrics.record(region, {
    outcome: "completed",
    bytes: 40,
    queueMs: 1,
    roundTripMs: 1,
  });
  expect(metrics.snapshot().tasks["blockQueryOp.scan_region"]!.workUnits).toBe(
    2048
  );
});

test("small native writes retain twenty-task batches in their original order", () => {
  const queue: Task[] = Array.from({ length: 25 }, (_, i) => ({
    type: "blockWriteOp",
    id: `set-${i}`,
    op: "set",
    blockId: "minecraft:stone",
    location: { x: i, y: 64, z: 0 },
  }));
  expect(takeTasks(queue, () => 0, 100).map((t) => t.id)).toEqual(
    Array.from({ length: 20 }, (_, i) => `set-${i}`)
  );
  expect(queue).toHaveLength(5);
});

test("large fills and bulk writes retain twenty-task batches without reordering", () => {
  const from = { x: 0, y: 64, z: 0 };
  const to = { x: 31, y: 95, z: 31 };
  const writes: Task[] = Array.from({ length: 22 }, (_, i): Task =>
    i % 2 === 0
      ? {
          type: "blockWriteOp",
          id: `write-${i}`,
          op: "fill",
          blockId: "minecraft:stone",
          from,
          to,
        }
      : {
          type: "blockWriteBatchOp",
          id: `write-${i}`,
          stopOnError: true,
          operations: [{ from, to, blockId: "minecraft:stone" }],
        }
  );
  const queue = [...writes, read("after")];
  expect(takeTasks(queue, () => 0, 100).map((task) => task.id)).toEqual(
    Array.from({ length: 20 }, (_, i) => `write-${i}`)
  );
  expect(queue.map((task) => task.id)).toEqual([
    "write-20",
    "write-21",
    "after",
  ]);
  expect(takeTasks(queue, () => 0, 100).map((task) => task.id)).toEqual([
    "write-20",
    "write-21",
    "after",
  ]);
});

test("extended write groups consume dispatch budget without crossing barriers", () => {
  const position = { x: 0, y: 64, z: 0 };
  const groups = Array.from({ length: 3 }, (_, i): Task => ({
    type: "blockWriteBatchOp",
    id: String(i),
    smallWrites: true,
    stopOnError: false,
    operations: Array.from({ length: 256 }, () => ({
      from: position,
      to: position,
      blockId: "minecraft:stone",
    })),
  }));
  const queue = [...groups, read("after")];
  expect(readCost(queue[0]!)).toBeUndefined();
  expect(takeTasks(queue, () => 0, 100).map((t) => t.id)).toEqual(["0", "1"]);
  expect(queue.map((t) => t.id)).toEqual(["2", "after"]);
});

test("view dispatch uses 256-ray units and preserves actual ray telemetry", () => {
  const view: Task = {
    type: "blockQueryOp",
    id: "view",
    op: "view",
    width: 240,
    rowStart: 0,
    rowEnd: 16,
  };
  expect(readCost(view)).toBe(150);
  const queue = [view, { ...view, id: "second" }, read("after", true)];
  expect(
    takeTasks(queue, () => 0, 100, 20, { budget: 160 }).map((t) => t.id)
  ).toEqual(["after", "view"]);
  const views = Array.from({ length: 5 }, (_, i) => ({
    ...view,
    id: `view-${i}`,
  }));
  expect(takeTasks(views, () => 0, 100).map((task) => task.id)).toEqual([
    "view-0",
    "view-1",
    "view-2",
    "view-3",
  ]);
  expect(views.map((task) => task.id)).toEqual(["view-4"]);
  const metrics = new TaskPerformance();
  metrics.record(view, {
    outcome: "completed",
    bytes: 10,
    queueMs: 1,
    roundTripMs: 2,
  });
  expect(metrics.snapshot().tasks["blockQueryOp.view"]!.workUnits).toBe(3840);
});

test("the default budget admits twenty sparse reads or sixteen full region slices", () => {
  const sparse = Array.from({ length: 22 }, (_, i) => read(`scan-${i}`, true));
  expect(takeTasks(sparse, () => 0, 100).map((task) => task.id)).toEqual(
    Array.from({ length: 20 }, (_, i) => `scan-${i}`)
  );
  expect(sparse.map((task) => task.id)).toEqual(["scan-20", "scan-21"]);
  const regions: Task[] = Array.from({ length: 17 }, (_, i) => ({
    type: "blockQueryOp",
    id: `region-${i}`,
    op: "scan_region",
    count: 2048,
  }));
  expect(takeTasks(regions, () => 0, 100).map((task) => task.id)).toEqual(
    Array.from({ length: 16 }, (_, i) => `region-${i}`)
  );
  expect(regions.map((task) => task.id)).toEqual(["region-16"]);
});

test("two large native mutations share a dispatch while later reads stay after them", () => {
  const queue: Task[] = [
    ...Array.from({ length: 2 }, (_, i): Task => ({
      type: "blockWriteOp",
      id: `fill-${i}`,
      op: "fill",
      blockId: "minecraft:stone",
      from: { x: 0, y: 64, z: 0 },
      to: { x: 31, y: 95, z: 31 },
    })),
    read("after"),
  ];
  expect(takeTasks(queue, () => 0, 100).map((task) => task.id)).toEqual([
    "fill-0",
    "fill-1",
    "after",
  ]);
  expect(queue).toEqual([]);
});

test("dispatch backs off only after sustained slow ticks and recovers with hysteresis", () => {
  const budget = new DispatchBudget();
  const sample = (slow: number, now: number) =>
    budget.observe(
      {
        tickIntervalsMs: Array.from({ length: 100 }, (_, i) =>
          i < slow ? 90 : 50
        ),
      },
      now
    );
  sample(100, 5000);
  expect(budget.current(5000)).toBe(640);
  sample(12, 10000);
  sample(20, 15000);
  expect(budget.current(15000)).toBe(640);
  sample(20, 20000);
  expect(budget.current(20000)).toBe(40);
  sample(5, 25000);
  expect(budget.current(25000)).toBe(40);
  sample(0, 30000);
  expect(budget.current(30000)).toBe(640);
  sample(50, 35000);
  sample(50, 40000);
  expect(budget.current(40000)).toBe(40);
  expect(budget.current(61000)).toBe(640);
});

test("invalid or short samples cannot throttle dispatch", () => {
  const budget = new DispatchBudget();
  for (let i = 0; i < 3; i++) {
    budget.observe({ tickIntervalsMs: [100] }, i);
    budget.observe(
      { tickIntervalsMs: [NaN, ...Array<number>(100).fill(100)] },
      i
    );
    budget.observe({ tickIntervalsMs: Array<number>(300).fill(100) }, i);
  }
  expect(budget.current(5)).toBe(640);
});

test("metrics count complete uniform proofs, ordinary first slices and refused views separately", () => {
  const task = {
    type: "blockQueryOp",
    op: "scan_region",
    id: "volume",
    from: { x: 0, y: 0, z: 0 },
    to: { x: 31, y: 31, z: 31 },
    count: 2048,
    offset: 0,
    probeUniform: true,
  } as const;
  expect(
    taskWorkUnits(task, {
      offset: 0,
      count: 32768,
      uniform: { block: "minecraft:air", states: {} },
    })
  ).toBe(32768);
  expect(taskWorkUnits(task, { offset: 0, count: 2048 })).toBe(2048);
  expect(
    taskWorkUnits(
      {
        type: "blockQueryOp",
        op: "view",
        id: "camera",
        guard: { from: task.from, to: task.to },
        width: 96,
        rowStart: 0,
        rowEnd: 42,
      },
      { notReady: true }
    )
  ).toBe(0);
});
