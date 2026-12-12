/** Local Bun benchmark. Run one mode per process so RSS measurements are
 * independent. No world or network connection is needed. */
import assert from "node:assert/strict";
import { agentContext } from "../../src/agent/context.js";
import { analyzeSurvey } from "../../src/scan/analysis.js";
import { readVolume } from "../../src/scan/reader.js";
import type { SurfaceObservation } from "../../src/scan/types.js";
import { SchematicTool } from "../../src/tools/core/schematic.js";
import type { BlockQueryOpArgs, World } from "../../src/types/minecraft.js";

const mode = process.argv[2];
const median = (samples: number[]) =>
  [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
const rssMiB = () => {
  Bun.gc(true);
  return Math.round(process.memoryUsage().rss / 1048576);
};

if (mode === "plan" || mode === "layers") {
  const tool = new SchematicTool();
  // This plan must be computable without any world operations.
  tool.setWorld({} as World);
  const plan = (end: number) =>
    mode === "layers"
      ? tool.execute({
          action: "plan",
          size: [end + 1, end + 1, end + 1],
          palette: ["stone", "dirt"],
          voxels: [
            [(end + 1) ** 3 / 2, 0],
            [(end + 1) ** 3 / 2, 1],
          ],
        })
      : tool.execute({
          action: "plan",
          regions: [
            { x: 0, y: 0, z: 0, x2: end, y2: end, z2: end, block: "stone" },
          ],
        });
  await plan(11);
  const startMiB = rssMiB();
  const times = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const result = await plan(99);
    times.push(performance.now() - start);
    assert(result.success, result.message ?? "Plan failed");
    const data = result.data as { uniqueCells: number; fillOps: number };
    assert.equal(data.uniqueCells, 1_000_000);
    assert.equal(data.fillOps, 32);
  }
  console.log({
    startMiB,
    peakMiB: process.resourceUsage().maxRSS / 1024,
    medianMs: median(times),
    times,
  });
} else if (mode === "queue") {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  const world = {
    supportsRegionReads: true,
    async blockQueryOp({ op, offset, count }: BlockQueryOpArgs) {
      assert.equal(op, "scan_region");
      requests++;
      await gate;
      return {
        statusCode: 0,
        statusMessage: "",
        data: {
          offset,
          count,
          palette: [{ block: "minecraft:stone", states: {} }],
          indices: Array<number>(count!).fill(0),
        },
      };
    },
  } as World;
  const startMiB = rssMiB();
  const reads = Array.from({ length: 64 }, (_, i) =>
    agentContext.run(
      {
        controllerKey: String(i),
        agentId: "test",
        initialized: true,
        closed: false,
      },
      async () => {
        const result = await readVolume(world, {
          min: { x: 80, y: -60, z: 80 },
          max: { x: 111, y: -29, z: 111 },
        });
        assert(result.coverage.complete);
        assert.equal(result.coverage.observed, 32768);
      }
    )
  );
  await Bun.sleep(50);
  console.log({ startMiB, waitingMiB: rssMiB(), requests });
  release();
  await Promise.all(reads);
  assert.equal(requests, 64 * 16);
} else if (mode === "survey") {
  const surface: SurfaceObservation = {
    kind: "surface",
    dimension: "minecraft:overworld",
    resolution: 1,
    bounds: { min: { x: 0, z: 0 }, max: { x: 63, z: 63 } },
    coverage: { requested: 4096, observed: 4096, unknown: 0, complete: true },
    capture: { startedAt: 0, completedAt: 0 },
    readCalls: 16,
    columns: Array.from({ length: 4096 }, (_, i) => ({
      x: i % 64,
      z: Math.floor(i / 64),
      y: 64,
      blockName: "minecraft:stone",
    })),
  };
  const times = [];
  for (let i = 0; i < 11; i++) {
    const start = performance.now();
    const result = analyzeSurvey(surface, { width: 32, depth: 32, height: 6 });
    if (i >= 2) times.push(performance.now() - start);
    assert(result.sites.length > 0);
  }
  console.log({ medianMs: median(times), times });
} else {
  throw new Error(
    "Run bun tests/bds/bridge-workloads.ts plan|layers|queue|survey"
  );
}
