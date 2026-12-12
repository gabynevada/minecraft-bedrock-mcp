import { volumeStrategy } from "../src/scan/planner.js";
import { describe, expect, test } from "bun:test";
import {
  regionScanLayout,
  regionSelection,
  regionBox,
  regionLocation,
  RegionPalette,
  readRegionSlice,
} from "../behavior-pack/src/region-scan.js";
import { readVolume, readPackedVolume } from "../src/scan/reader.js";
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

test("irregular scans stitch confirmed air, mixed states and unloaded cells in order", async () => {
  const layout = regionScanLayout(
    bounds.min,
    { x: 15, y: 87, z: 15 },
    13,
    2048
  );
  const sample = ({ x, y, z }: Bounds3["min"]) => {
    if (x === 6 && z === -8 && y !== 67) return null;
    if ((y === 64 && z > -8) || (y === 67 && z < 5))
      return { block: "minecraft:air", states: {} };
    return {
      block: "minecraft:oak_stairs",
      states: { weirdo_direction: (x + 8) % 4 },
    };
  };
  const expected = new RegionPalette();
  for (let i = 0; i < layout.count; i++)
    expected.add(sample(regionLocation(layout, i)));
  const probes: Bounds3[] = [];
  let reads = 0;
  let pauses = 0;
  const result = await readRegionSlice(
    layout,
    undefined,
    async (min, max) => {
      probes.push({ min, max });
      return min.y !== 65;
    },
    (point) => {
      reads++;
      return sample(point);
    },
    async () => {
      pauses++;
    }
  );
  expect(probes).toEqual([
    { min: { x: -8, y: 64, z: -7 }, max: { x: 15, y: 64, z: 15 } },
    { min: { x: -8, y: 65, z: -8 }, max: { x: 15, y: 66, z: 15 } },
    { min: { x: -8, y: 67, z: -8 }, max: { x: 15, y: 67, z: 4 } },
  ]);
  expect(reads).toBe(11 + 1152 + 21);
  expect(pauses).toBe(1 + 72 + 2);
  expect(result.palette).toEqual(expected.palette);
  expect(result.indices).toEqual(expected.indices);
});

test("large partial retries skip air predicates and read only requested cells", async () => {
  const layout = regionScanLayout(bounds.min, bounds.max, 13, 2048);
  const selected = regionSelection(layout.count, [
    [7, 256],
    [1000, 512],
  ])!;
  const reads: Bounds3["min"][] = [];
  const result = await readRegionSlice(
    layout,
    selected,
    async () => {
      throw new Error("unexpected probe");
    },
    (point) => {
      reads.push(point);
      return null;
    },
    () => undefined
  );
  expect(reads).toEqual(selected.map((i) => regionLocation(layout, i)));
  expect(result.indices).toEqual(Array<number>(selected.length).fill(-1));
});

test("native air coverage includes irregular slices and keeps aligned slices intact", async () => {
  for (const [side, fallback] of [
    [24, 384],
    [30, 540],
    [31, 651],
    [32, 0],
  ] as const) {
    const min = { x: 0, y: 0, z: 0 };
    const max = { x: side - 1, y: side - 1, z: side - 1 };
    let reads = 0;
    for (let offset = 0; offset < side ** 3; offset += 2048) {
      const count = Math.min(2048, side ** 3 - offset);
      const layout = regionScanLayout(min, max, offset, count);
      let probes = 0;
      const result = await readRegionSlice(
        layout,
        undefined,
        async () => {
          probes++;
          return true;
        },
        () => {
          reads++;
          return { block: "minecraft:air", states: {} };
        },
        () => undefined
      );
      expect(probes).toBeLessThanOrEqual(5);
      if (side === 32) expect(probes).toBe(1);
      expect(result.indices).toEqual(Array<number>(count).fill(0));
      expect(result.palette).toEqual([{ block: "minecraft:air", states: {} }]);
    }
    expect(reads).toBe(fallback);
  }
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

test("one negotiated proof covers a full volume, including state", async () => {
  const f = fixture(() => ({
    offset: 0,
    count: 32768,
    uniform: { block: "minecraft:oak_log", states: { pillar_axis: "x" } },
  }));
  Object.assign(f.world, { supportsUniformRegions: true });
  const result = await readPackedVolume(f.world, bounds);
  expect(result.coverage.complete).toBe(true);
  expect(result.indices.every((i) => i === 1)).toBe(true);
  expect(result.palette).toEqual([
    { block: "minecraft:oak_log", states: { pillar_axis: "x" } },
  ]);
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).toMatchObject({
    op: "scan_region",
    probeUniform: true,
    count: 2048,
    offset: 0,
  });
});

test("sparse reads preserve both end cells and fetch fresh state every time", async () => {
  const base = { block: "minecraft:oak_log", states: { pillar_axis: "y" } };
  let axis = "x";
  const f = fixture(() => ({
    offset: 0,
    count: 32768,
    base,
    exceptions: [
      [0, { block: "minecraft:air", states: {} }],
      [32767, { ...base, states: { pillar_axis: axis } }],
    ],
  }));
  Object.assign(f.world, {
    supportsUniformRegions: true,
    supportsSparseRegions: true,
  });
  for (axis of ["x", "z"]) {
    const r = await readPackedVolume(f.world, bounds);
    expect(r.coverage.complete).toBe(true);
    expect(r.indices[0]).toBe(2);
    expect(r.indices.subarray(1, -1).every((i) => i === 1)).toBe(true);
    expect(r.indices[32767]).toBe(3);
    expect(r.palette).toEqual([
      base,
      { block: "minecraft:air", states: {} },
      { ...base, states: { pillar_axis: axis } },
    ]);
  }
  expect(f.calls).toHaveLength(2);
  expect(f.calls.every((a) => a.probeSparse)).toBe(true);
});

test("a rejected sparse proof publishes no palette or coverage", async () => {
  const base = { block: "minecraft:stone", states: {} };
  const change = { block: "minecraft:air", states: {} };
  for (const invalid of [
    { offset: 1 },
    { count: 2048 },
    { uniform: base },
    { base: { ...base, states: null } },
    { exceptions: [] },
    { exceptions: [[-1, change]] },
    { exceptions: [[32768, change]] },
    {
      exceptions: [
        [0, change],
        [0, change],
      ],
    },
    {
      exceptions: [
        [2, change],
        [1, change],
      ],
    },
    {
      exceptions: [
        [0, change],
        [1, { ...change, states: { bad: Infinity } }],
      ],
    },
    { exceptions: Array.from({ length: 65 }, (_, i) => [i, change]) },
    {},
  ]) {
    const f = fixture(() => ({
      offset: 0,
      count: 32768,
      base,
      exceptions: [[0, change]],
      ...invalid,
    }));
    Object.assign(f.world, {
      supportsUniformRegions: true,
      supportsSparseRegions: !!Object.keys(invalid).length,
    });
    const r = await readPackedVolume(f.world, bounds);
    expect(r.coverage.observed).toBe(0);
    expect(r.palette).toHaveLength(0);
  }
});

test("mixed regions reuse the first slice and skip the probe on all following slices", async () => {
  const f = fixture((a) => ({
    offset: a.offset,
    count: a.count,
    palette: [
      { block: a.offset ? "minecraft:dirt" : "minecraft:stone", states: {} },
    ],
    indices: Array<number>(a.count!).fill(0),
  }));
  Object.assign(f.world, { supportsUniformRegions: true });
  const result = await readPackedVolume(f.world, bounds);
  expect(result.coverage.observed).toBe(32768);
  expect(f.calls).toHaveLength(16);
  expect(f.calls.filter((a) => a.probeUniform)).toHaveLength(1);
  expect(result.indices[0]).not.toBe(result.indices[32767]);
});

test("malformed, contradictory or unsolicited uniform results never invent coverage", async () => {
  for (const invalid of [
    { count: 1 },
    { offset: 1 },
    { indices: [0] },
    { uniform: { block: "air", states: {} } },
    { uniform: { block: "minecraft:stone", states: { bad: NaN } } },
    {},
  ]) {
    const f = fixture(() => ({
      offset: 0,
      count: 32768,
      uniform: { block: "minecraft:air", states: {} },
      ...invalid,
    }));
    Object.assign(f.world, {
      supportsUniformRegions: Object.keys(invalid).length > 0,
    });
    const result = await readPackedVolume(f.world, bounds);
    expect(result.coverage.observed).toBe(0);
    expect(result.palette).toHaveLength(0);
  }
});

test("partial coverage never gets replaced by a later uniform proof", async () => {
  const f = fixture((args) => {
    const n = args.count!;
    return {
      offset: args.offset,
      count: n,
      palette:
        args.offset === 0 ? [{ block: "minecraft:stone", states: {} }] : [],
      indices: Array.from({ length: n }, (_, i) =>
        !args.offset && !i ? 0 : -1
      ),
      ...(args.ranges ? { ranges: args.ranges } : {}),
    };
  });
  Object.assign(f.world, {
    supportsUniformRegions: true,
    supportsRegionRanges: true,
  });
  const result = await readPackedVolume(f.world, bounds);
  expect(result.coverage.observed).toBe(1);
  expect(result.indices[0]).toBe(1);
  expect(f.calls.filter((a) => a.probeUniform)).toHaveLength(1);
  expect(f.calls.find((a) => a.ranges)?.ranges).toEqual([[1, 2047]]);
});

test("adaptive scheduling reads live cells and restores uniform proofs after a change", async () => {
  let mixed = true;
  const f = fixture((a) => {
    if (!mixed && a.probeUniform)
      return {
        offset: 0,
        count: 32768,
        uniform: { block: "minecraft:air", states: {} },
      };
    return {
      offset: a.offset,
      count: a.count,
      palette: [
        {
          block: mixed && a.offset ? "minecraft:stone" : "minecraft:air",
          states: {},
        },
      ],
      indices: Array<number>(a.count!).fill(0),
    };
  });
  Object.assign(f.world, { supportsUniformRegions: true });
  const read = async (probe: boolean, count: number) => {
    f.calls.length = 0;
    const volume = await readPackedVolume(f.world, {
      min: bounds.max,
      max: bounds.min,
    });
    expect(volume.coverage.complete).toBe(true);
    expect(f.calls).toHaveLength(count);
    expect(!!f.calls[0]?.probeUniform).toBe(probe);
    expect(volume.palette).toHaveLength(mixed ? 2 : 1);
  };
  await read(true, 16);
  for (let i = 0; i < 8; i++) await read(false, 16);
  await read(true, 16);
  mixed = false;
  await read(false, 16);
  await read(true, 1);
  mixed = true;
  await read(true, 16);
  Object.assign(f.world, { mutationEpoch: 1 });
  await read(true, 16);
  Object.assign(f.world, { connectionSignal: new AbortController().signal });
  await read(true, 16);
});

test("scheduling hints stay scoped and bounded", () => {
  const world = fixture().world;
  const a = { role: "admin", principal: "a" };
  const b = { role: "admin", principal: "b" };
  volumeStrategy(world, bounds, a).observed(true);
  expect(volumeStrategy(world, bounds, b).parallel).toBe(false);
  expect(volumeStrategy(world, bounds, a).parallel).toBe(true);
  for (let i = 0; i < 128; i++)
    volumeStrategy(
      world,
      { ...bounds, max: { ...bounds.max, x: i + 100 } },
      a
    ).observed(true);
  expect(volumeStrategy(world, bounds, a).parallel).toBe(false);
});
