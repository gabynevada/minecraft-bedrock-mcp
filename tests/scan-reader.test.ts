import { optimizeBlocks, type Position } from "../src/utils/block-optimizer.js";
import { describe, expect, test } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import {
  readSurface,
  readVolume,
  readPackedVolume,
  validateBounds2,
  validateBounds3,
} from "../src/scan/reader.js";
import { exportSchematic } from "../src/scan/export.js";
import type { Bounds3 } from "../src/scan/types.js";
import type { BlockQueryOpArgs, World } from "../src/types/minecraft.js";
import { isAreaTracked } from "../src/utils/integration/ensure-loaded.js";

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
    expect(isAreaTracked(f.world, leaseName)).toBe(false);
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
    // Only the initial window of sixteen and its bounded retry are sent.
    expect(f.calls).toHaveLength(32);
    expect(volume.coverage.unknown).toBe(32768);
    f.calls.length = 0;
    const surface = await readSurface(f.world, {
      min: { x: 0, z: 0 },
      max: { x: 63, z: 63 },
    });
    expect(f.calls).toHaveLength(32);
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

test("compact volume recovery separates fully missing, partial and short slices without overwriting known blocks", async () => {
  const f = fixture((a, n) => {
    if (a.op === "scan")
      return {
        blocks: a.locations!.map((p) => ({
          ...p,
          block: "minecraft:dirt",
          states: {},
        })),
      };
    const indices = Array<number>(a.count!).fill(-1);
    const cold = n <= 3;
    if (cold && a.offset === 2048) {
      indices.fill(0);
      indices[2] = -1;
      return {
        offset: a.offset,
        count: a.count,
        palette: [{ block: "minecraft:air", states: {} }],
        indices,
      };
    }
    const palette = cold
      ? []
      : [{ block: "minecraft:oak_log", states: { pillar_axis: "x" } }];
    if (!cold) indices.fill(0);
    return { offset: a.offset, count: a.count, indices, palette };
  }, true);
  Object.assign(f.world, { supportsRegionReads: true });
  const obs = await readPackedVolume(f.world, box(4100));
  expect(
    f.calls
      .filter((a) => a.op === "scan_region")
      .map((a) => [a.offset, a.count])
  ).toEqual([
    [0, 2048],
    [2048, 2048],
    [4096, 4],
    [0, 2048],
    [4096, 4],
  ]);
  expect(f.calls.find((a) => a.op === "scan")?.locations).toEqual([
    { x: 2050, y: 64, z: 0 },
  ]);
  expect(obs.coverage.complete).toBe(true);
  expect(obs.indices.byteLength).toBe(8200);
  expect(obs.palette).toHaveLength(3);
  const rle = exportSchematic(obs, undefined, "rle");
  expect(rle.palette).toEqual([
    "",
    "minecraft:oak_log",
    "minecraft:air",
    "minecraft:dirt",
  ]);
  expect(rle.voxels).toEqual([
    [2048, 1],
    [2, 2],
    [1, 3],
    [2045, 2],
    [4, 1],
  ]);
  expect(rle.paletteStates[1]).toEqual({ pillar_axis: "x" });
  expect(exportSchematic(obs, ["dirt"], "rle").voxels).toEqual([
    [2050, 0],
    [1, 1],
    [2049, 0],
  ]);
});

test("compact survey retries only whole missing slices and keeps a short final slice aligned", async () => {
  const f = fixture((a, n) => {
    if (!a.compact)
      return {
        columns: a.columns!.map((p) => ({
          ...p,
          y: 53,
          blockName: "minecraft:dirt",
        })),
      };
    const cold = n <= 3 && a.offset !== 512;
    const indices = Array<number>(a.count!).fill(cold ? -1 : 0);
    if (a.offset === 512) indices[11] = -1;
    return {
      offset: a.offset,
      count: a.count,
      indices,
      palette: cold ? [] : [{ blockName: "minecraft:stone", y: 51 }],
    };
  }, true);
  Object.assign(f.world, { supportsCompactReads: true });
  const result = await readSurface(f.world, {
    min: { x: 0, z: 0 },
    max: { x: 32, z: 31 },
  });
  expect(result.coverage.complete).toBe(true);
  expect(
    f.calls.filter((a) => a.compact).map((a) => [a.offset, a.count])
  ).toEqual([
    [0, 512],
    [512, 512],
    [1024, 32],
    [0, 512],
    [1024, 32],
  ]);
  expect(f.calls.find((a) => a.columns)?.columns).toEqual([{ x: 28, z: 15 }]);
  expect(result.columns[523]?.y).toBe(53);
  expect(result.columns[1055]?.y).toBe(51);
});

test("native surface failures and skipped requests recover in compact batches after loading", async () => {
  let loaded = false;
  const counts: number[] = [];
  const world = {
    supportsCompactReads: true,
    runCommand: async (command: string) => {
      loaded = command.startsWith("tickingarea add");
      return { statusCode: 0, statusMessage: "" };
    },
    blockQueryOp: async (a: BlockQueryOpArgs) => {
      if (a.op === "loaded")
        return { statusCode: 0, statusMessage: "", data: { loaded: true } };
      if (!loaded) return { statusCode: -1, statusMessage: "unloaded" };
      counts.push(a.count!);
      return {
        statusCode: 0,
        statusMessage: "",
        data: {
          offset: a.offset,
          count: a.count,
          palette: [{ y: 64, blockName: "minecraft:dirt" }],
          indices: Array(a.count!).fill(0),
        },
      };
    },
  } as unknown as World;
  expect(
    (await readSurface(world, { min: { x: 0, z: 0 }, max: { x: 63, z: 63 } }))
      .coverage.complete
  ).toBe(true);
  expect(counts).toEqual(Array(8).fill(512));
  expect(loaded).toBe(false);
});

test("a cold leading slice stops new dispatch until loading and retries untouched slices only", async () => {
  let leased = false;
  const before: number[] = [],
    after: number[] = [];
  const world = {
    supportsRegionReads: true,
    // Otherwise all slices leave at once.
    gentleReads: true,
    runCommand: async (cmd: string) => {
      leased = cmd.startsWith("tickingarea add");
      return { statusCode: 0, statusMessage: "" };
    },
    blockQueryOp: async (a: BlockQueryOpArgs) => {
      if (a.op === "loaded")
        return { statusCode: 0, statusMessage: "", data: { loaded: true } };
      (leased ? after : before).push(a.offset!);
      const cold = !leased && a.offset === 0;
      return {
        statusCode: 0,
        statusMessage: "",
        data: {
          offset: a.offset,
          count: a.count,
          palette: cold ? [] : [{ block: "minecraft:stone", states: {} }],
          indices: Array(a.count!).fill(cold ? -1 : 0),
        },
      };
    },
  } as unknown as World;
  const obs = await readPackedVolume(world, box(32768));
  expect(obs.coverage.complete).toBe(true);
  expect(before.length).toBeLessThan(16);
  expect(after).toContain(0);
  expect(
    [...before.filter((n) => n !== 0), ...after].sort((a, b) => a - b)
  ).toEqual(Array.from({ length: 16 }, (_, i) => i * 2048));
});

test("direct region extraction matches ordered greedy fills across holes, filters and state variants", () => {
  const palette = [
    { block: "minecraft:air", states: {} },
    { block: "minecraft:oak_log", states: { pillar_axis: "x" } },
    { block: "minecraft:oak_log", states: { pillar_axis: "z" } },
    { block: "minecraft:stone", states: {} },
  ];
  let seed = 402;
  for (const [width, height, depth] of [
    [1, 4, 7],
    [9, 1, 6],
    [4, 8, 1],
    [7, 5, 9],
  ] as const) {
    const n = width * height * depth;
    for (let pass = 0; pass < 6; pass++) {
      const indices = Uint16Array.from({ length: n }, () => {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        return seed % 5;
      });
      const grid = {
        kind: "volume",
        dimension: "minecraft:overworld",
        resolution: 1,
        bounds: {
          min: { x: -8, y: 2, z: 9 },
          max: { x: width - 9, y: height + 1, z: depth + 8 },
        },
        coverage: { requested: n, observed: n, unknown: 0, complete: true },
        capture: { startedAt: 0, completedAt: 0 },
        readCalls: 1,
        indices,
        palette,
      } as const;
      const filter = pass % 2 ? ["oak_log"] : undefined;
      const out = exportSchematic(grid, filter);
      const groups = new Map<number, Position[]>();
      for (let i = 0; i < n; i++) {
        const slot = indices[i]!;
        if (
          !slot ||
          (filter && palette[slot - 1]!.block !== "minecraft:oak_log")
        )
          continue;
        if (!groups.has(slot)) groups.set(slot, []);
        groups.get(slot)!.push({
          x: i % width,
          y: Math.floor(i / (width * depth)),
          z: Math.floor(i / width) % depth,
        });
      }
      expect(out.regions).toEqual(
        [...groups].flatMap(([slot, points]) =>
          optimizeBlocks(points).rectangles.map(({ from, to }) => ({
            ...from,
            x2: to.x,
            y2: to.y,
            z2: to.z,
            ...palette[slot - 1]!,
          }))
        )
      );
      expect(exportSchematic(grid, filter, "rle").voxels).toEqual(out.voxels);
    }
  }
});
