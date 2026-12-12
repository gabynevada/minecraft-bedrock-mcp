import { describe, expect, test } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import {
  readSurface,
  readVolume,
  validateBounds2,
  validateBounds3,
} from "../src/scan/reader.js";
import { exportSchematic } from "../src/scan/export.js";
import type { Bounds3 } from "../src/scan/types.js";
import type { BlockQueryOpArgs, World } from "../src/types/minecraft.js";
import { activeTickingAreas } from "../src/utils/integration/ensure-loaded.js";

const box = (count: number): Bounds3 => ({
  min: { x: 0, y: 64, z: 0 },
  max: { x: count - 1, y: 64, z: 0 },
});
function fixture(
  handler: (args: BlockQueryOpArgs, call: number) => unknown,
  acquire = false
) {
  const calls: BlockQueryOpArgs[] = [];
  const commands: string[] = [];
  const world = {
    blockQueryOp: async (args: BlockQueryOpArgs) => {
      if (args.op === "loaded")
        return { statusCode: 0, statusMessage: "", data: { loaded: true } };
      calls.push(args);
      return {
        statusCode: 0,
        statusMessage: "",
        data: handler(args, calls.length),
      };
    },
    runCommand: async (command: string) => {
      commands.push(command);
      return { statusCode: acquire ? 0 : -1, statusMessage: "" };
    },
  } as unknown as World;
  return { world, calls, commands };
}

describe("bounded scan reader", () => {
  test("strict inclusive bounds reject fractions, missing coordinates, unsafe integers and caps", () => {
    expect(
      validateBounds3({
        min: { x: 1, y: 319, z: 2 },
        max: { x: 0, y: 318, z: 1 },
      })
    ).toEqual({ min: { x: 0, y: 318, z: 1 }, max: { x: 1, y: 319, z: 2 } });
    for (const value of [1.2, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        validateBounds3({ ...box(1), min: { x: value, y: 64, z: 0 } })
      ).toThrow();
    }
    expect(() =>
      validateBounds3({ ...box(1), min: { x: 0, y: 320, z: 0 } })
    ).toThrow();
    expect(() => validateBounds3({ min: { x: 0, y: 0 } } as Bounds3)).toThrow();
    expect(() => validateBounds3(box(32769))).toThrow();
    expect(() =>
      validateBounds2({ min: { x: 0, z: 0 }, max: { x: 64, z: 63 } })
    ).toThrow();
  });

  test("loaded volume uses bounded batches and no tickingarea, preserving actual air and states", async () => {
    const f = fixture((args) => ({
      blocks: args.locations!.map((p) => ({
        ...p,
        block: p.x % 2 ? "minecraft:air" : "minecraft:oak_stairs",
        loaded: true,
        states: p.x % 2 ? {} : { weirdo_direction: 2 },
      })),
    }));
    const result = await readVolume(f.world, box(600));
    expect(f.calls.map((call) => call.locations!.length)).toEqual([512, 88]);
    expect(f.commands).toEqual([]);
    expect(result.coverage).toEqual({
      requested: 600,
      observed: 600,
      unknown: 0,
      complete: true,
    });
    expect(result.points[0]?.states).toEqual({ weirdo_direction: 2 });
    expect(result.points[1]?.block).toBe("minecraft:air");
    expect(result.capture.completedAt).toBeGreaterThanOrEqual(
      result.capture.startedAt
    );
  });

  test("partial failed batch retries only missing cells without replay duplication", async () => {
    const f = fixture((args, call) => {
      if (call === 2) throw new Error("transient bridge failure");
      return {
        blocks: args.locations!.map((p) => ({
          ...p,
          block: "minecraft:stone",
          states: {},
          loaded: true,
        })),
      };
    }, true);
    const result = await readVolume(f.world, box(600));
    expect(f.calls.map((call) => call.locations!.length)).toEqual([
      512, 88, 88,
    ]);
    expect(result.points).toHaveLength(600);
    expect(new Set(result.points.map((p) => `${p.x},${p.y},${p.z}`)).size).toBe(
      600
    );
    expect(result.coverage.complete).toBe(true);
    expect(exportSchematic(result).stats.matched).toBe(600);
    expect(f.commands[0]).toStartWith("tickingarea add ");
    expect(f.commands[1]).toStartWith("tickingarea remove ");
    const leaseName = f.commands[1]!.split(" ")[2]!;
    expect(activeTickingAreas.has(leaseName)).toBe(false);
  });

  test("malformed, missing and conflicting replies stay unknown and do not contaminate other coordinates", async () => {
    const f = fixture(() => ({
      blocks: [
        { x: 0, y: 64, z: 0, block: "minecraft:air", loaded: true },
        { x: 0, y: 64, z: 0, block: "minecraft:stone", loaded: true },
        { x: 1, y: 64, z: 0, block: "minecraft:air", loaded: false },
        {
          x: 2,
          y: 64,
          z: 0,
          block: "minecraft:stone",
          states: { invalid: [] },
        },
        { x: 3, y: 64, z: 0, block: "minecraft:air", loaded: true },
        { x: 3, y: 64, z: 0, block: "minecraft:air", loaded: true },
        { x: 90, y: 64, z: 0, block: "minecraft:diamond_block", loaded: true },
      ],
    }));
    const result = await readVolume(f.world, box(5));
    expect(result.coverage).toEqual({
      requested: 5,
      observed: 1,
      unknown: 4,
      complete: false,
    });
    expect(result.points[3]?.block).toBe("minecraft:air");
    expect(
      result.points.filter((p) => !p.loaded).every((p) => p.block === null)
    ).toBe(true);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]!.locations!.map((p) => p.x)).toEqual([0, 1, 2, 4]);
  });

  test("surface batches retain known ground metadata but not invented empty-column coverage", async () => {
    const f = fixture((args) => ({
      columns: args.columns!.map((p) =>
        p.x === 1
          ? { ...p, y: null, blockName: null }
          : {
              ...p,
              y: 64,
              blockName: "minecraft:water",
              groundY: 62,
              groundBlock: "minecraft:dirt",
            }
      ),
    }));
    const result = await readSurface(f.world, {
      min: { x: 0, z: 0 },
      max: { x: 299, z: 0 },
    });
    expect(f.calls.map((call) => call.columns!.length)).toEqual([256, 44, 1]);
    expect(result.columns).toHaveLength(300);
    expect(result.coverage).toEqual({
      requested: 300,
      observed: 299,
      unknown: 1,
      complete: false,
    });
    expect(result.columns[0]).toMatchObject({
      groundY: 62,
      groundBlock: "minecraft:dirt",
    });
    expect(f.calls.every((call) => call.yMax === 319)).toBe(true);
  });

  test("surface conflicting duplicates and invalid heights remain unknown", async () => {
    const f = fixture(() => ({
      columns: [
        { x: 0, z: 0, y: 64, blockName: "minecraft:grass_block" },
        { x: 0, z: 0, y: 65, blockName: "minecraft:grass_block" },
        { x: 1, z: 0, y: 320, blockName: "minecraft:stone" },
      ],
    }));
    const result = await readSurface(f.world, {
      min: { x: 0, z: 0 },
      max: { x: 1, z: 0 },
    });
    expect(result.coverage.unknown).toBe(2);
    expect(result.columns.every((c) => c.y === null)).toBe(true);
  });

  test("transport failures stop the sweep before queuing the remaining batches", async () => {
    const f = fixture(() => {
      throw new Error("bridge timed out");
    });
    const volume = await readVolume(f.world, box(32768));
    // Only the initial four-request window and its bounded retry are sent.
    expect(f.calls).toHaveLength(8);
    expect(volume.coverage.unknown).toBe(32768);
    f.calls.length = 0;
    const surface = await readSurface(f.world, {
      min: { x: 0, z: 0 },
      max: { x: 63, z: 63 },
    });
    expect(f.calls).toHaveLength(8);
    expect(surface.coverage.unknown).toBe(4096);
  });

  test("missing non-air states are unknown rather than exporting an invented default orientation", async () => {
    const f = fixture((args) => ({
      blocks: args.locations!.map((p) => ({
        ...p,
        loaded: true,
        block: p.x === 0 ? "minecraft:oak_stairs" : "minecraft:air",
      })),
    }));
    const result = await readVolume(f.world, box(2));
    expect(result.coverage).toEqual({
      requested: 2,
      observed: 1,
      unknown: 1,
      complete: false,
    });
    const output = exportSchematic(result);
    expect(output.palette).toEqual(["", "minecraft:air"]);
    expect(output.voxels).toEqual([
      [1, 0],
      [1, 1],
    ]);
  });

  test("RLE export rejects out-of-bounds aliases and recovers reordered samples", async () => {
    const f = fixture((args) => ({
      blocks: args.locations!.map((p) => ({
        ...p,
        loaded: true,
        block: p.x ? "minecraft:air" : "minecraft:stone",
        states: {},
      })),
    }));
    const result = await readVolume(f.world, box(2));
    const expected = exportSchematic(result, undefined, "rle");
    result.points.reverse();
    expect(exportSchematic(result, undefined, "rle")).toEqual(expected);
    result.points.reverse();
    result.points[0]!.x = 2;
    result.points[0]!.z = -1;
    const compact = exportSchematic(result, undefined, "rle");
    expect(compact.voxels).toEqual([
      [1, 0],
      [1, 1],
    ]);
    expect(compact.palette).toEqual(["", "minecraft:air"]);
    expect(compact.stats.unknown).toBe(1);
  });

  test("cancellation stops reads and removes its lease without the cancelled signal", async () => {
    const controller = new AbortController();
    const commands: string[] = [];
    const world = {
      blockQueryOp: async () => ({
        statusCode: 0,
        statusMessage: "",
        data: { blocks: [] },
      }),
      runCommand: async (command: string) => {
        commands.push(command);
        if (command.startsWith("tickingarea add ")) controller.abort();
        else expect(agentContext.getStore()?.signal).toBeUndefined();
        return { statusCode: 0, statusMessage: "" };
      },
    } as unknown as World;
    await expect(
      agentContext.run(
        {
          controllerKey: "reader-test",
          agentId: "reader-test",
          initialized: true,
          closed: false,
          signal: controller.signal,
        },
        () => readVolume(world, box(1))
      )
    ).rejects.toThrow();
    expect(commands).toHaveLength(2);
    expect(commands[1]).toStartWith("tickingarea remove ");
  });
});

test("compact surface slices preserve liquid floors, skip malformed entries and retry only gaps", async () => {
  const f = fixture((args) => {
    if (args.compact) {
      expect(args.columns).toBeUndefined();
      expect(args.from).toEqual({ x: -8, y: 70, z: -8 });
      expect(args.to).toEqual({ x: 8, y: 70, z: 24 });
      const indices = Array<number>(args.count!).fill(0);
      if (args.offset === 0) indices.splice(0, 4, -1, 1, 2, 999);
      return {
        count: args.count,
        offset: args.offset,
        palette: [
          { blockName: "minecraft:stone", y: 50, x: 800, z: 800 },
          {
            blockName: "minecraft:water",
            y: 63,
            groundY: 55,
            groundBlock: "minecraft:dirt",
          },
          { blockName: "minecraft:grass_block", y: 71 },
        ],
        indices,
      };
    }
    return {
      columns: args.columns!.map((p) => ({
        ...p,
        y: 49,
        blockName: "minecraft:sand",
      })),
    };
  }, true);
  Object.assign(f.world, { supportsCompactReads: true });
  const result = await readSurface(
    f.world,
    { min: { x: -8, z: -8 }, max: { x: 8, z: 24 } },
    70
  );
  expect(f.calls.map((c) => c.count)).toEqual([512, 49, undefined]);
  expect(f.calls[2]!.columns).toEqual([
    { x: -8, z: -8 },
    { x: -6, z: -8 },
    { x: -5, z: -8 },
  ]);
  expect(result.coverage.complete).toBe(true);
  expect(result.columns[1]).toEqual({
    x: -7,
    z: -8,
    y: 63,
    blockName: "minecraft:water",
    groundY: 55,
    groundBlock: "minecraft:dirt",
  });
  expect(result.columns[560]).toEqual({
    x: 8,
    z: 24,
    y: 50,
    blockName: "minecraft:stone",
  });
});

test("misaligned compact heightmaps never shift columns", async () => {
  const f = fixture(() => ({
    offset: 1,
    count: 2,
    palette: [{ y: 20, blockName: "minecraft:dirt" }],
    indices: [0, 0],
  }));
  Object.assign(f.world, { supportsCompactReads: true });
  const result = await readSurface(f.world, {
    min: { x: 0, z: 0 },
    max: { x: 1, z: 0 },
  });
  expect(result.coverage.unknown).toBe(2);
});
