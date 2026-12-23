import { expect, mock, test } from "bun:test";
import type { TaskBlockQueryOp } from "../src/transport/task-protocol.js";

await mock.module("@minecraft/server", () => ({
  BlockPermutation: {},
  BlockStates: {},
  BlockTypes: {},
  BlockVolume: class {},
  system: { currentTick: 0, runTimeout: (fn: () => void) => setTimeout(fn, 0) },
  world: {
    getDimension: () => ({
      getBlockFromRay: (_eye: unknown, direction: { x: number }) => {
        const unloaded = direction.x > 0;
        return {
          block: {
            location: { x: unloaded ? 11 : -3, y: -61, z: 5 },
            get typeId() {
              if (unloaded)
                throw Object.assign(new Error("not loaded and ticking"), {
                  name: "LocationInUnloadedChunkError",
                });
              return "minecraft:stone";
            },
          },
          face: "Up",
          faceLocation: { x: 0.5, y: 1, z: 0.5 },
        };
      },
    }),
  },
}));
const { handleBlockQueryOp } =
  await import("../behavior-pack/src/block-ops.js");

test("a view ray that reaches a chunk which is not ticking is a miss", async () => {
  const task: TaskBlockQueryOp = {
    type: "blockQueryOp",
    id: "view",
    op: "view",
    eye: { x: 0, y: -58, z: 0 },
    forward: { x: 0, y: 0, z: 1 },
    right: { x: 1, y: 0, z: 0 },
    up: { x: 0, y: 1, z: 0 },
    width: 2,
    height: 1,
  };
  const result = await handleBlockQueryOp(task);
  expect(result.statusMessage).toBe("");
  expect(result.statusCode).toBe(0);
  const { palette, rays } = result.data as {
    palette: string[];
    rays: number[];
  };
  expect(palette).toEqual(["minecraft:stone"]);
  expect(rays.slice(0, 5)).toEqual([1, 0, -3, -61, 5]);
  expect(rays.slice(6)).toEqual([0, 0, 0, 0, 0, 0]);
});
