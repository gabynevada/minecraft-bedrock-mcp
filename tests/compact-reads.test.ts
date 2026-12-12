import { expect, test } from "bun:test";
import { flushBeforeTask } from "../behavior-pack/src/task-results.js";
import {
  encodeSurface,
  surfaceLocations,
  ViewRays,
} from "../behavior-pack/src/compact-reads.js";
import { LookTool } from "../src/tools/core/look.js";
import type { BlockQueryOpArgs, World } from "../src/types/minecraft.js";
import { readCost, taskWorkUnits } from "../src/transport/task-performance.js";

test("compact heightmap uses bounded x-fastest slices, palette offsets and explicit unknowns", () => {
  const task = {
    type: "blockQueryOp" as const,
    op: "heightmap" as const,
    id: "test",
    compact: true,
    from: { x: -4, y: 70, z: -3 },
    to: { x: 4, y: 70, z: 1 },
    yMax: 70,
    offset: 8,
    count: 4,
  };
  expect(surfaceLocations(task).map(({ x, z }) => ({ x, z }))).toEqual([
    { x: 4, z: -3 },
    { x: -4, z: -2 },
    { x: -3, z: -2 },
    { x: -2, z: -2 },
  ]);
  expect(taskWorkUnits(task)).toBe(4);
  expect(readCost(task)).toBe(10);
  const full = { ...task, count: 512, to: { x: 50, y: 70, z: 20 } };
  expect(surfaceLocations(full)).toHaveLength(512);
  expect(readCost(full)).toBe(20);
  expect(flushBeforeTask(full)).toBe(true);
  expect(flushBeforeTask({ ...full, count: 256 })).toBe(false);
  expect(() =>
    surfaceLocations({ ...task, count: 513, to: { x: 50, y: 70, z: 20 } })
  ).toThrow();
  expect(() => surfaceLocations({ ...task, yMax: 50 })).toThrow();
  const water = {
    y: 55,
    blockName: "minecraft:water",
    groundY: 51,
    groundBlock: "minecraft:dirt",
  };
  const deeper = { ...water, groundY: 50 };
  expect(
    encodeSurface([water, { y: null, blockName: null }, water, deeper], 8)
  ).toEqual({
    offset: 8,
    count: 4,
    palette: [water, deeper],
    indices: [0, -1, 0, 1],
  });
});

test("sky runs preserve glass misses and render identically to uncompressed frames", async () => {
  async function render(compact: boolean, corrupt?: "run" | "rows" | "index") {
    const tool = new LookTool();
    tool.setWorld({
      supportsCompactReads: compact,
      localPlayer: null,
      getPlayers: async () => [],
      runCommand: async () => ({ statusCode: -1, statusMessage: "" }),
      blockQueryOp: async (a: BlockQueryOpArgs) => {
        if (a.op === "loaded")
          return {
            statusCode: 0,
            statusMessage: "",
            data: { loaded: true, checked: 1 },
          };
        expect(!!a.compact).toBe(compact);
        const out = new ViewRays(compact);
        const n = a.width! * (a.rowEnd! - a.rowStart!);
        for (let i = 0; i < n; i++) {
          if (i % 12 === 0) out.hit(1, 3, 4, 65, 2, 20);
          else out.miss(i % 12 === 1 ? 8 : 0);
        }
        const rays = out.flush();
        if (compact)
          expect(rays.slice(0, 13)).toEqual([
            1, 3, 4, 65, 2, 20, 0, 8, 0, 0, 0, 0, -10,
          ]);
        return {
          statusCode: 0,
          statusMessage: "",
          data: {
            stride: 6,
            rowStart: corrupt === "rows" ? a.rowEnd : a.rowStart,
            rowEnd: a.rowEnd,
            palette: ["minecraft:stone"],
            rays:
              corrupt === "run"
                ? [-n - 1]
                : corrupt === "index"
                  ? [2, ...rays.slice(1)]
                  : rays,
          },
        };
      },
    } as unknown as World);
    return tool.execute({ x: 0, y: 70, z: 0, quality: "low" });
  }
  const plain = await render(false);
  const compact = await render(true);
  expect(plain.success).toBe(true);
  expect(compact.success).toBe(true);
  expect(compact.images).toHaveLength(1);
  expect(compact.images).toEqual(plain.images);
  expect(compact.data).toEqual(plain.data);
  for (const corrupt of ["run", "rows", "index"] as const)
    expect((await render(true, corrupt)).success).toBe(false);
});
