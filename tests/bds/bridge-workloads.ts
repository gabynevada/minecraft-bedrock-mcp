/** Local Bun benchmark. Run one mode per process so RSS measurements are
 * independent. No world or network connection is needed. */
import assert from "node:assert/strict";
import { agentContext } from "../../src/agent/context.js";
import { analyzeSurvey, validateSite } from "../../src/scan/analysis.js";
import { heapStats } from "bun:jsc";
import { OperationReceipts } from "../../src/transport/operation-receipts.js";
import {
  planCube,
  calculateCubePositions,
} from "../../src/utils/geometry/cube-calculator.js";
import { optimizeBlocks } from "../../src/utils/block-optimizer.js";
import { exportSchematic } from "../../src/scan/export.js";
import { readPackedVolume, readVolume } from "../../src/scan/reader.js";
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

if (mode === "rotated") {
  const tool = new SchematicTool();
  let lookups = 0;
  tool.setWorld({
    async blockQueryOp({ op }: BlockQueryOpArgs) {
      assert.equal(op, "describe");
      lookups++;
      return {
        statusCode: 0,
        statusMessage: "",
        data: { example: { states: {} } },
      };
    },
  } as World);
  const times = [];
  for (let i = 0; i < 8; i++) {
    const start = performance.now();
    const result = await tool.execute({
      action: "plan",
      transform: { rotation: 90 },
      regions: [
        { x: 0, y: 0, z: 0, x2: 63, y2: 63, z2: 63, block: "stone" },
        { x: 16, y: 16, z: 16, x2: 47, y2: 47, z2: 47, block: "dirt" },
      ],
    });
    if (i) times.push(performance.now() - start);
    assert(result.success, result.message ?? "Plan failed");
    const data = result.data as { uniqueCells: number; fillOps: number };
    assert.equal(data.uniqueCells, 262144);
    assert.equal(data.fillOps, 11);
  }
  console.log({ lookups, medianMs: median(times), times });
} else if (mode === "stripes" || mode === "checker") {
  const tool = new SchematicTool();
  tool.setWorld({} as World);
  const voxels: [number, number][] = [];
  for (let i = 0; i < 32768; i++) {
    const slot = mode === "stripes" ? i % 2 : (i + (i >> 5) + (i >> 10)) % 2;
    const last = voxels[voxels.length - 1];
    if (last && last[1] === slot) last[0]++;
    else voxels.push([1, slot]);
  }
  const times = [];
  for (let i = 0; i < 11; i++) {
    const start = performance.now();
    const result = await tool.execute({
      action: "plan",
      size: [32, 32, 32],
      palette: ["stone", "dirt"],
      voxels,
    });
    if (i >= 2) times.push(performance.now() - start);
    assert(result.success, result.message ?? "Plan failed");
    const data = result.data as { uniqueCells: number; fillOps: number };
    assert.equal(data.uniqueCells, 32768);
    assert.equal(data.fillOps, mode === "stripes" ? 32 : 32768);
  }
  console.log({ mode, medianMs: median(times), times });
} else if (mode === "plan" || mode === "layers") {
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
} else if (
  mode === "full" ||
  mode === "fragmented" ||
  mode === "validate" ||
  mode === "validate-points"
) {
  const bounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 31, y: 31, z: 31 } };
  const site = { bounds: { min: { x: 0, y: 1, z: 0 }, max: bounds.max } };
  const world = {
    supportsRegionReads: true,
    async blockQueryOp({ offset, count }: BlockQueryOpArgs) {
      const indices = Array.from({ length: count! }, (_, j) => {
        const i = offset! + j;
        if (mode === "full") return 0;
        if (mode === "fragmented") return (i + (i >> 5) + (i >> 10)) % 2;
        return Number(i >= 1024);
      });
      return {
        statusCode: 0,
        statusMessage: "",
        data: {
          offset,
          count,
          indices,
          palette: [
            { block: "minecraft:stone", states: {} },
            {
              block: mode === "fragmented" ? "minecraft:dirt" : "minecraft:air",
              states: {},
            },
          ],
        },
      };
    },
  } as World;
  const grid =
    mode === "validate-points"
      ? await readVolume(world, bounds)
      : await readPackedVolume(world, bounds);
  const times = [];
  for (let i = 0; i < 13; i++) {
    const started = performance.now();
    const result:
      | ReturnType<typeof validateSite>
      | ReturnType<typeof exportSchematic> = mode.startsWith("validate")
      ? validateSite(grid, site)
      : exportSchematic(grid);
    if (i >= 4) times.push(performance.now() - started);
    if ("status" in result) assert.equal(result.status, "clear");
    else if (mode === "full") assert.equal(result.regions?.length, 1);
    else assert.equal(result.regionsTruncated, true);
  }
  console.log({ mode, medianMs: median(times), times });
} else if (mode === "packed" || mode === "points") {
  const bounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 31, y: 31, z: 31 } };
  const states = { weirdo_direction: 2, upside_down_bit: true };
  const world = {
    supportsRegionReads: true,
    async blockQueryOp({ offset, count }: BlockQueryOpArgs) {
      return {
        statusCode: 0,
        statusMessage: "",
        data: {
          offset,
          count,
          palette: [{ block: "minecraft:oak_stairs", states }],
          indices: Array<number>(count!).fill(0),
        },
      };
    },
  } as World;
  const read = mode === "packed" ? readPackedVolume : readVolume;
  const times = [];
  for (let i = 0; i < 11; i++) {
    const start = performance.now();
    const result = exportSchematic(await read(world, bounds), undefined, "rle");
    if (i >= 2) times.push(performance.now() - start);
    assert.deepEqual(result.voxels, [[32768, 1]]);
    assert.deepEqual(result.palette, ["", "minecraft:oak_stairs"]);
    assert.deepEqual(result.paletteStates, [{}, states]);
  }
  Bun.gc(true);
  const before = heapStats().heapSize;
  const retained = await Promise.all(
    Array.from({ length: 4 }, () => read(world, bounds))
  );
  Bun.gc(true);
  console.log({
    medianMs: median(times),
    retainedHeapBytes: heapStats().heapSize - before,
    times,
  });
  for (const scan of retained) assert.equal(scan.coverage.observed, 32768);
} else if (mode === "cube" || mode === "cube-points") {
  const a = { x: 0, y: 0, z: 0 },
    b = { x: 31, y: 31, z: 31 };
  const times = [];
  for (let i = 0; i < 11; i++) {
    const start = performance.now();
    const plan: ReturnType<typeof planCube> =
      mode === "cube"
        ? planCube(a, b, false)
        : optimizeBlocks(calculateCubePositions(a, b));
    if (i >= 2) times.push(performance.now() - start);
    assert.equal(plan.originalBlockCount, 32768);
    assert.deepEqual(plan.rectangles, [{ from: a, to: b }]);
  }
  console.log({ medianMs: median(times), times });
} else if (mode === "receipts") {
  const receipts = new OperationReceipts();
  const times = [];
  for (let i = 0; i < 11; i++) {
    const start = performance.now();
    for (let n = 0; n < 1000; n++) {
      const id = String(i * 1000 + n);
      receipts.start(id, "admin", "generation");
      receipts.complete(
        { id, statusCode: 0, statusMessage: "ok" },
        "generation"
      );
    }
    if (i >= 2) times.push(performance.now() - start);
    assert.equal(receipts.read(String(i * 1000), "admin"), undefined);
    assert.equal(
      receipts.read(String(i * 1000 + 999), "admin")?.outcome,
      "completed"
    );
  }
  console.log({ medianMs: median(times), times });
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
    "Run bun tests/bds/bridge-workloads.ts plan|rotated|layers|stripes|checker|queue|survey|packed|points|cube|cube-points|receipts|full|fragmented|validate|validate-points"
  );
}
