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
