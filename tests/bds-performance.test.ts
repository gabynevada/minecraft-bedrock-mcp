import { expect, test } from "bun:test";
import { summarize } from "./bds/performance-evidence.js";
import { bdsSuites } from "./bds/suite-manifest.js";

function counters(completed: number, timedOut = 0) {
  return {
    connected: true as const,
    queueDepth: 0,
    pendingCount: 0,
    tasks: {
      "blockQueryOp.scan_region": {
        completed,
        failed: 0,
        timedOut,
        cancelled: 0,
        workUnits: completed * 2048,
      },
    },
    bridge: { currentBytes: 100, peakBytes: undefined },
    bedrock: { currentBytes: 200, peakBytes: 250 },
  };
}
const calls = [30, 40, 10, 20].map((ms) => ({ label: "read", ms }));

test("the performance profile runs all native fixtures in order", () => {
  expect(
    bdsSuites.filter((s) => s.profile === "performance").map((s) => s.path)
  ).toEqual([
    "tests/bds/region-performance.ts",
    "tests/bds/concurrent-performance.ts",
    "tests/bds/shared-performance.ts",
  ]);
});

test("per-fixture summaries subtract earlier work, preserve memory and compute latency percentiles", () => {
  const report = summarize(counters(3), counters(5), { calls });
  expect(report.errors).toEqual([]);
  expect(report.tasks["blockQueryOp.scan_region"]).toMatchObject({
    completed: 2,
    workUnits: 4096,
  });
  expect(report.memory.after.bedrock.peakBytes).toBe(250);
  expect(report.latency).toEqual({ calls: 4, p50Ms: 20, p95Ms: 40, maxMs: 40 });
});

test("the performance gate rejects incomplete evidence, timeouts, resets and undrained work", () => {
  expect(() => summarize(counters(1), counters(2), { calls: [] })).toThrow();
  expect(() =>
    summarize(counters(1), counters(2), { calls: [{ label: "read", ms: -1 }] })
  ).toThrow();
  for (const after of [
    counters(1),
    counters(3, 1),
    counters(0),
    { ...counters(3), pendingCount: 1 },
    { ...counters(3), queueDepth: 1 },
  ]) {
    expect(
      summarize(counters(1), after, { calls }).errors.length
    ).toBeGreaterThan(0);
  }
});
