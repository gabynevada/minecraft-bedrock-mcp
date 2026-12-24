import { expect, test } from "bun:test";
import { BuildShapeTool } from "../src/tools/advanced/building/build-shape.js";
import type { World } from "../src/types/minecraft.js";
import type { BlockWriteOperation } from "../src/types/block-writes.js";
import { calculateCubePositions } from "../src/utils/geometry/cube-calculator.js";
import {
  optimizeBlocks,
  calculateVolume,
} from "../src/utils/block-optimizer.js";
import { applyDirectionalTransform } from "../src/utils/integration/rotation-transformer.js";
import { isBenignZeroFill } from "../src/utils/integration/ensure-loaded.js";
import { executeBuildWithOptimization } from "../src/utils/integration/build-executor.js";
import { agentContext } from "../src/agent/context.js";
import { PackBridge } from "../src/transport/pack-bridge.js";

test("direct cube plans match ordered optimized fills for solids, shells, thin boxes and all directions", async () => {
  const tool = new BuildShapeTool();
  const sent: BlockWriteOperation[] = [];
  tool.setWorld({
    supportsGuardedWrites: true,
    writeBlocks: async (ops, options) => {
      expect(options?.requireLoaded).toBe(true);
      sent.push(...ops);
      return ops.map((rect) => ({
        success: true,
        placed: calculateVolume(rect),
      }));
    },
  } satisfies Partial<World> as World);
  const from = { x: -2, y: 52, z: 7 };
  for (const to of [
    { x: -2, y: 52, z: 7 },
    { x: -1, y: 53, z: 10 },
    { x: 2, y: 58, z: 3 },
    { x: 3, y: 54, z: 4 },
    { x: 1, y: 55, z: 10 },
    { x: 29, y: 83, z: 38 },
  ])
    for (const direction of [
      "+x",
      "-x",
      "+y",
      "-y",
      "+z",
      "-z",
      "custom",
    ] as const)
      for (const hollow of [false, true]) {
        sent.length = 0;
        const reference = optimizeBlocks(
          applyDirectionalTransform(calculateCubePositions(from, to, hollow), {
            direction,
          }).positions
        );
        const r = await tool.execute({
          shape: "cube",
          params: {
            x1: to.x,
            y1: to.y,
            z1: to.z,
            x2: from.x,
            y2: from.y,
            z2: from.z,
            direction,
            hollow,
          },
        });
        expect(r.success).toBe(true);
        expect(sent.map(({ from, to }) => ({ from, to }))).toEqual(
          reference.rectangles
        );
        expect(r.data).toMatchObject({
          requestedBlocks: reference.originalBlockCount,
          blocksPlaced: reference.originalBlockCount,
          fullyPlaced: true,
        });
      }
});

test("guarded single-batch writes acquire a lease only after explicit nonexecution", async () => {
  for (const scenario of [
    "ready",
    "cold",
    "lost",
    "partial",
    "ambiguous",
    "legacy",
  ]) {
    const bridge = new PackBridge(0);
    bridge["session"].features.bulkBlockWrites = true;
    bridge["session"].features.regionReadiness = true;
    bridge["session"].features.guardedWrites = scenario !== "legacy";
    const calls: string[] = [];
    bridge.enqueueTask = async (task) => {
      const ok = (data: unknown) => ({
        id: task.id,
        statusCode: 0,
        statusMessage: "",
        data,
      });
      if (task.type === "cmd") {
        calls.push(task.cmd.split(" ")[1]!);
        return ok({});
      }
      if (task.type === "blockQueryOp") {
        calls.push(task.op);
        return ok({ loaded: true });
      }
      if (task.type !== "blockWriteBatchOp") throw Error("Unexpected task");
      calls.push(task.requireLoaded ? "guarded" : "write");
      if (task.requireLoaded) {
        if (scenario === "lost") throw Error("lost acknowledgement");
        if (scenario === "cold") return ok({ notStarted: "REGION_NOT_LOADED" });
        if (scenario === "ambiguous")
          return ok({
            notStarted: "REGION_NOT_LOADED",
            receipts: [{ success: true, placed: 8 }],
          });
      }
      return ok({
        receipts: [{ success: true, placed: scenario === "partial" ? 1 : 8 }],
      });
    };
    const tool = new BuildShapeTool();
    tool.setWorld(bridge.world);
    const r = await tool.execute({
      shape: "cube",
      params: { x1: 0, y1: 20, z1: 0, x2: 1, y2: 21, z2: 1 },
    });
    const leased = ["add", "loaded", "write", "remove"];
    expect(calls).toEqual(
      scenario === "cold"
        ? ["guarded", ...leased]
        : scenario === "legacy"
          ? leased
          : ["guarded"]
    );
    if (scenario === "lost" || scenario === "ambiguous")
      expect(r).toMatchObject({
        success: false,
        outcome: "unknown",
        retryable: false,
      });
    else
      expect(r.data).toMatchObject({
        blocksPlaced: scenario === "partial" ? 1 : 8,
        fullyPlaced: scenario !== "partial",
      });
  }
});

/** Runs one shape on a pack that accepts every write, and returns what it sent. */
async function built(shape: string, params: Record<string, unknown>) {
  const sent: BlockWriteOperation[] = [];
  const tool = new BuildShapeTool();
  tool.setWorld({
    supportsGuardedWrites: true,
    writeBlocks: async (ops) => {
      sent.push(...ops);
      return ops.map((op) => ({ success: true, placed: calculateVolume(op) }));
    },
  } satisfies Partial<World> as World);
  return { result: await tool.execute({ shape, params }), sent };
}

const center = { centerX: 0, centerY: 70, centerZ: 0 };

test("coordinates beyond the world are refused instead of looping forever", async () => {
  const far = 2 ** 53;
  for (const [shape, params] of [
    ["line", { x1: far, y1: 70, z1: 0, x2: far + 2, y2: 70, z2: 0 }],
    ["sphere", { ...center, centerX: 1e17, radius: 2 }],
    ["sphere", { ...center, centerZ: -1e17, radius: 2 }],
    ["paraboloid", { ...center, centerX: 1e17, radius: 3, height: 4 }],
    [
      "hyperboloid",
      { ...center, centerX: 1e17, baseRadius: 4, waistRadius: 2, height: 5 },
    ],
    [
      "bezier",
      {
        startX: 0,
        startY: 70,
        startZ: 0,
        endX: 9,
        endY: 70,
        endZ: 0,
        controlPoints: [{ x: 1e17, y: 70, z: 0 }],
      },
    ],
  ] as const) {
    const { result, sent } = await built(shape, params);
    expect(result.success).toBe(false);
    expect(result.message).toContain("beyond valid coordinates");
    expect(sent).toEqual([]);
  }
});

test("the options of a shape reach its blocks", async () => {
  const helix = { ...center, radius: 4, height: 9, turns: 1.5 };
  const bowl = { ...center, radius: 4, height: 5 };
  const blocks = async (shape: string, params: Record<string, unknown>) => {
    const { result, sent } = await built(shape, params);
    expect(result.success).toBe(true);
    return sent;
  };
  const left = await blocks("helix", helix);
  const right = await blocks("helix", { ...helix, chirality: "right" });
  expect(left).not.toEqual(right);
  expect(await blocks("helix", { ...helix, clockwise: false })).toEqual(right);
  expect(await blocks("helix", { ...helix, clockwise: true })).toEqual(left);
  expect(
    await blocks("helix", { ...helix, clockwise: true, chirality: "right" })
  ).toEqual(right);
  const height = (ops: BlockWriteOperation[]) => [
    Math.min(...ops.map((op) => op.from.y)),
    Math.max(...ops.map((op) => op.to.y)),
  ];
  expect(height(right)).toEqual([70, 79]);
  expect(
    height(await blocks("helix", { ...helix, direction: "negative" }))
  ).toEqual([61, 70]);
  expect(height(await blocks("paraboloid", { ...bowl, axis: "x" }))).toEqual([
    66, 74,
  ]);
  const widest = (ops: BlockWriteOperation[]) =>
    ops.find((op) => op.from.x === -4 || op.to.x === 4)!.from.y;
  expect(widest(await blocks("paraboloid", bowl))).toBe(74);
  expect(
    widest(await blocks("paraboloid", { ...bowl, direction: "negative" }))
  ).toBe(70);
  // An upright ring that is taller than an area near the bottom allows.
  const ring = { ...center, centerY: -60, majorRadius: 6, minorRadius: 2 };
  expect((await built("torus", ring)).result.success).toBe(true);
  expect(
    (await built("torus", { ...ring, axis: "x" })).result.message
  ).toContain("beyond valid coordinates");
});

test("a line keeps its unknown outcome, and a lost connection does not hide one", async () => {
  const params = { x1: 0, y1: 70, z1: 0, x2: 9, y2: 74, z2: 0 };
  for (const disconnect of [false, true]) {
    const connection = new AbortController();
    const tool = new BuildShapeTool();
    tool.setWorld({
      connectionSignal: connection.signal,
      runCommand: async () => ({ statusCode: 0, statusMessage: "" }),
      writeBlocks: async () => {
        if (disconnect) connection.abort(Error("Pack disconnected"));
        throw Error("lost acknowledgement");
      },
    } as Partial<World> as World);
    expect(await tool.execute({ shape: "line", params })).toMatchObject({
      success: false,
      outcome: "unknown",
      retryable: false,
      data: { blocksPlaced: 0, requestedBlocks: 10, placementUncertain: true },
    });
  }
});

test("shapes stop at the highest block, 319", async () => {
  const at = (centerY: number) => ({ centerX: 0, centerY, centerZ: 0 });
  for (const [shape, top, params] of [
    ["sphere", 316, { radius: 3.5 }],
    ["cylinder", 316, { radius: 3, height: 4 }],
    ["ellipsoid", 316, { radiusX: 2, radiusY: 3, radiusZ: 2 }],
    ["torus", 318, { majorRadius: 4, minorRadius: 1 }],
    ["helix", 315, { radius: 3, height: 4, turns: 1 }],
    ["paraboloid", 316, { radius: 3, height: 4 }],
    ["hyperboloid", 316, { baseRadius: 3, waistRadius: 1, height: 4 }],
  ] as const) {
    const highest = await built(shape, { ...at(top), ...params });
    expect(highest.result.success).toBe(true);
    expect(Math.max(...highest.sent.map((op) => op.to.y))).toBe(319);
    const above = await built(shape, { ...at(top + 1), ...params });
    expect(above.result.success).toBe(false);
    expect(above.sent).toEqual([]);
  }
  const line = { x1: 0, z1: 0, x2: 3, z2: 0, y1: 318 };
  expect((await built("line", { ...line, y2: 319 })).result.success).toBe(true);
  expect((await built("line", { ...line, y2: 320 })).sent).toEqual([]);
});

test("a connection lost between batches does not hide confirmed blocks", async () => {
  // Separate blocks, so that they take two batches of up to 64.
  const positions = Array.from({ length: 100 }, (_, i) => ({
    x: i * 2,
    y: 70,
    z: 0,
  }));
  for (const [lostAfter, placed] of [
    [1, 64],
    [2, 100],
  ] as const) {
    const connection = new AbortController();
    let batches = 0;
    const world = {
      connectionSignal: connection.signal,
      runCommand: async () => ({ statusCode: 0, statusMessage: "" }),
      writeBlocks: async (ops: BlockWriteOperation[]) => {
        if (++batches === lostAfter)
          connection.abort(Error("World connection changed"));
        return ops.map(() => ({ success: true, placed: 1 }));
      },
    } as Partial<World> as World;
    const r = await agentContext.run(
      { signal: connection.signal } as Parameters<typeof agentContext.run>[0],
      () => executeBuildWithOptimization(world, positions, "minecraft:stone")
    );
    expect(r).toMatchObject({
      success: placed === 100,
      data: { blocksPlaced: placed, requestedBlocks: 100 },
    });
    if (placed < 100) expect(r.message).toContain("World connection changed");
  }
});

test("only a fill of exactly zero blocks counts as nothing to do", () => {
  for (const text of ["0 blocks filled", "Error: 0 Blocks filled."])
    expect(isBenignZeroFill(Error(text))).toBe(true);
  for (const text of ["10 blocks filled", "200 blocks filled"])
    expect(isBenignZeroFill(Error(text))).toBe(false);
});
