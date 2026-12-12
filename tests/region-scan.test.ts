import { describe, expect, test } from "bun:test";
import {
  regionScanLayout,
  regionSelection,
  regionBox,
  regionLocation,
  RegionPalette,
} from "../behavior-pack/src/region-scan.js";
import { readVolume } from "../src/scan/reader.js";
import type { Bounds3 } from "../src/scan/types.js";
import type { BlockQueryOpArgs, World } from "../src/types/minecraft.js";
import { FakeWorld } from "./helpers/fake-world.js";
import { PackBridge } from "../src/transport/pack-bridge.js";

const bounds: Bounds3 = {
  min: { x: -8, y: 64, z: -8 },
  max: { x: 23, y: 95, z: 23 },
};
const small: Bounds3 = {
  min: { x: 0, y: 64, z: 0 },
  max: { x: 3, y: 64, z: 0 },
};

function fixture(
  handler?: (args: BlockQueryOpArgs, fake: FakeWorld) => unknown
) {
  const fake = new FakeWorld();
  const calls: BlockQueryOpArgs[] = [];
  const world = {
    supportsRegionReads: true,
    blockQueryOp: async (args: BlockQueryOpArgs) => {
      calls.push(args);
      if (handler)
        return { statusCode: 0, statusMessage: "", data: handler(args, fake) };
      return fake.executeTask({ type: "blockQueryOp", id: "test", ...args });
    },
    runCommand: async () => ({ statusCode: -1, statusMessage: "no lease" }),
  } as unknown as World;
  return { world, fake, calls };
}

describe("compact region scans", () => {
  test("layout follows x/z/y order across negative coordinates and slice boundaries", () => {
    const layout = regionScanLayout(bounds.min, bounds.max, 1022, 4);
    expect(
      Array.from({ length: 4 }, (_, i) => regionLocation(layout, i))
    ).toEqual([
      { x: 22, y: 64, z: 23 },
      { x: 23, y: 64, z: 23 },
      { x: -8, y: 65, z: -8 },
      { x: -7, y: 65, z: -8 },
    ]);
  });

  test("invalid slices and bounds fail before any world work", () => {
    for (const [offset, count] of [
      [0, 0],
      [-1, 1],
      [0, 2049],
      [32767, 2],
      [0.5, 1],
      [0, NaN],
      [Infinity, 1],
    ])
      expect(() =>
        regionScanLayout(bounds.min, bounds.max, offset, count)
      ).toThrow();
    for (const from of [
      undefined,
      { x: 0.5, y: 64, z: 0 },
      { x: 0, y: -65, z: 0 },
      { x: 30000001, y: 64, z: 0 },
    ])
      expect(() => regionScanLayout(from, bounds.max, 0, 1)).toThrow();
    expect(() => regionScanLayout(bounds.max, bounds.min, 0, 1)).toThrow();
    expect(() =>
      regionScanLayout(bounds.min, { ...bounds.max, y: 96 }, 0, 1)
    ).toThrow();
  });

  test("palette deduplicates complete states, preserves variants and distinguishes unknown from air", () => {
    const palette = new RegionPalette();
    palette.add({
      block: "minecraft:oak_stairs",
      states: { upside_down_bit: false, weirdo_direction: 1 },
    });
    palette.add({
      block: "minecraft:oak_stairs",
      states: { weirdo_direction: 1, upside_down_bit: false },
    });
    palette.add({
      block: "minecraft:oak_stairs",
      states: { weirdo_direction: 2, upside_down_bit: false },
    });
    palette.add(null);
    palette.add({ block: "minecraft:air", states: {} });
    expect(palette.indices).toEqual([0, 0, 1, -1, 2]);
    expect(palette.palette).toHaveLength(3);
  });

  test("palette preserves keys, value types, and indices across the variant cache limit", () => {
    const result = new RegionPalette();
    const block = "test:custom";
    const variants = [
      { a: 1 },
      { b: 1 },
      { a: true },
      { a: "1" },
      { a: 1, b: false },
      {},
      ...Array.from({ length: 10 }, (_, i) => ({ a: i + 2, b: false })),
    ] satisfies Record<string, string | boolean | number>[];
    for (const states of variants) {
      result.add({ block, states });
      result.add({
        block,
        states: Object.fromEntries(Object.entries(states).reverse()),
      });
    }
    expect(result.indices).toEqual(variants.flatMap((_, i) => [i, i]));
    expect(result.palette.map(({ states }) => states)).toEqual(variants);
    result.add({ block, states: { b: false, a: 1 } });
    expect(result.indices[result.indices.length - 1]).toBe(4);
  });

  test("32768 cells use sixteen compact calls and preserve coordinate order", async () => {
    const f = fixture();
    const result = await readVolume(f.world, bounds);
    expect(result.coverage.complete).toBe(true);
    expect(result.readCalls).toBe(16);
    expect(
      f.calls.every(
        (c) => c.op === "scan_region" && c.count === 2048 && !c.locations
      )
    ).toBe(true);
    expect(result.points[1023]).toMatchObject({ x: 23, y: 64, z: 23 });
    expect(result.points[1024]).toMatchObject({ x: -8, y: 65, z: -8 });
    expect(result.points[result.points.length - 1]).toMatchObject(bounds.max);
    const legacyBytes = JSON.stringify(
      result.points.map(({ x, y, z }) => ({ x, y, z }))
    ).length;
    expect(JSON.stringify(f.calls).length).toBeLessThan(legacyBytes / 20);
  });

  test("older adapters retain legacy bounded location batches", async () => {
    const f = fixture();
    Object.defineProperty(f.world, "supportsRegionReads", { value: false });
    const result = await readVolume(f.world, small);
    expect(result.coverage.complete).toBe(true);
    expect(f.calls[0]!.op).toBe("scan");
    const bridge = new PackBridge(0);
    expect(bridge.world.supportsRegionReads).toBe(false);
    expect(
      (
        await bridge.world.blockQueryOp({
          op: "scan_region",
          from: small.min,
          to: small.max,
          offset: 0,
          count: 4,
        })
      ).statusCode
    ).toBeLessThan(0);
  });

  test("unknown cells alone are retried and state maps never alias between cells", async () => {
    const f = fixture((args, fake) =>
      args.op === "scan_region"
        ? {
            offset: 0,
            count: 4,
            palette: [
              {
                block: "minecraft:oak_stairs",
                states: { weirdo_direction: 2 },
              },
              { block: "minecraft:air", states: {} },
            ],
            indices: [0, -1, 1, 0],
          }
        : fake.executeTask({ type: "blockQueryOp", id: "retry", ...args }).data
    );
    const result = await readVolume(f.world, small);
    expect(f.calls[1]!.locations).toEqual([{ x: 1, y: 64, z: 0 }]);
    expect(result.coverage.complete).toBe(true);
    expect(result.points[2]!.block).toBe("minecraft:air");
    result.points[0]!.states.weirdo_direction = 3;
    expect(result.points[3]!.states.weirdo_direction).toBe(2);
  });

  test("malformed palettes and indices remain unknown without shifting positions", async () => {
    const f = fixture((args) =>
      args.op === "scan_region"
        ? {
            offset: 0,
            count: 4,
            palette: [
              { block: "minecraft:air", states: {} },
              { block: "minecraft:stone", states: { invalid: [] } },
            ],
            indices: [0, 1, 99, 0.5],
          }
        : { blocks: [] }
    );
    const result = await readVolume(f.world, small);
    expect(result.coverage).toEqual({
      requested: 4,
      observed: 1,
      unknown: 3,
      complete: false,
    });
    expect(result.points[0]!.block).toBe("minecraft:air");
    expect(f.calls[1]!.locations!.map((p) => p.x)).toEqual([1, 2, 3]);
  });

  test("inconsistent envelopes reject the whole slice", async () => {
    for (const patch of [
      { offset: 1 },
      { count: 3 },
      { indices: [0, 0, 0] },
      { palette: null },
    ]) {
      const f = fixture((args) =>
        args.op === "scan_region"
          ? {
              offset: 0,
              count: 4,
              indices: [0, 0, 0, 0],
              palette: [{ block: "minecraft:air", states: {} }],
              ...patch,
            }
          : { blocks: [] }
      );
      const result = await readVolume(f.world, small);
      expect(result.coverage.observed).toBe(0);
      expect(f.calls[1]!.locations).toHaveLength(4);
    }
  });
});

test("native box predicates only apply to complete cuboids", () => {
  expect(regionBox(regionScanLayout(bounds.min, bounds.max, 0, 2048))).toEqual({
    from: bounds.min,
    to: { x: 23, y: 65, z: 23 },
  });
  expect(
    regionBox(regionScanLayout(bounds.min, bounds.max, 13, 2048))
  ).toBeUndefined();
  expect(regionBox(regionScanLayout(bounds.min, bounds.max, 32, 64))).toEqual({
    from: { x: -8, y: 64, z: -7 },
    to: { x: 23, y: 64, z: -6 },
  });
});
test("sparse region selections require sorted non-overlapping in-bounds runs", () => {
  expect(
    regionSelection(7, [
      [0, 2],
      [4, 3],
    ])
  ).toEqual([0, 1, 4, 5, 6]);
  for (const ranges of [
    [],
    [[1, 0]],
    [[-1, 2]],
    [[1, 7]],
    [
      [0, 3],
      [2, 1],
    ],
    [
      [2, 1],
      [0, 1],
    ],
    [[1.5, 2]],
    [[1, 2, 3]],
  ])
    expect(() => regionSelection(7, ranges as [number, number][])).toThrow();
});
for (const malformed of [false, true])
  test(
    "mixed range replies preserve known slots, malformed=" + malformed,
    async () => {
      const box = { min: small.min, max: { ...small.max, x: 1023 } };
      const f = fixture((args, fake) => {
        if (!args.ranges)
          return {
            offset: 0,
            count: 1024,
            palette: [{ block: "minecraft:stone", states: {} }],
            indices: Array.from({ length: 1024 }, (_, i) =>
              i === 17 || i === 1010 ? 0 : -1
            ),
          };
        const data = fake.executeTask({
          type: "blockQueryOp",
          id: "test",
          ...args,
        }).data!;
        return malformed ? { ...(data as object), ranges: [[0, 1022]] } : data;
      });
      Object.defineProperty(f.world, "supportsRegionRanges", { value: true });
      const result = await readVolume(f.world, box);
      expect(f.calls).toHaveLength(2);
      expect(f.calls[1]?.ranges).toEqual([
        [0, 17],
        [18, 992],
        [1011, 13],
      ]);
      expect(result.coverage.observed).toBe(malformed ? 2 : 1024);
      for (const index of [17, 1010])
        expect(result.points[index]?.block).toBe("minecraft:stone");
      for (const index of [0, 16, 18, 1009, 1011, 1023])
        expect(result.points[index]?.loaded).toBe(!malformed);
    }
  );
