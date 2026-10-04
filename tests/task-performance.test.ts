import { expect, test } from "bun:test";
import type { Task } from "../src/transport/pack-bridge.js";
import {
  takeTasks,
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
