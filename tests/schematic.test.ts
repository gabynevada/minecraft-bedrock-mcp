import { describe, expect, test } from "bun:test";
import type { World } from "../src/types/minecraft.js";
import { SchematicTool } from "../src/tools/core/schematic.js";
import { BuildShapeTool } from "../src/tools/advanced/building/build-shape.js";
import { SequenceTool } from "../src/tools/core/sequence.js";
import { agentContext } from "../src/agent/context.js";
import { SchematicCheckpoints } from "../src/tools/core/schematic-checkpoints.js";
import type { PackedVolume } from "../src/scan/types.js";
import { PackTaskError } from "../src/transport/pack-errors.js";
import {
  transformPosition,
  transformStates,
} from "../src/tools/core/schematic-transform.js";
import { optimizeBlocks } from "../src/utils/block-optimizer.js";
import type {
  BlockWriteOperation,
  BlockWriteReceipt,
} from "../src/types/block-writes.js";

type States = Record<string, string | number | boolean>;
type Block = { block: string; states: States };
type Pos = { x: number; y: number; z: number };
const key = (p: Pos) => `${p.x},${p.y},${p.z}`;

function fixture(batched = false) {
  const blocks = new Map<string, Block>();
  const unknown = new Set<string>();
  const writes: Array<Pos & Block> = [];
  const defaults: Record<string, States> = {
    "minecraft:oak_log": { pillar_axis: "y" },
    "minecraft:oak_stairs": { weirdo_direction: 0, upside_down_bit: false },
    "minecraft:chest": { "minecraft:cardinal_direction": "north" },
    "minecraft:wooden_door": {
      direction: 0,
      door_hinge_bit: false,
      upper_block_bit: false,
      open_bit: false,
    },
    "minecraft:rail": { rail_direction: 0 },
  };
  const setBlock = async (
    p: Pos,
    block: string,
    options?: { states?: States }
  ) => {
    const states = options?.states ?? {};
    if (
      states.upper_block_bit === true &&
      blocks.get(key({ ...p, y: p.y - 1 }))?.block !== block
    ) {
      throw new Error("upper half needs lower half");
    }
    blocks.set(key(p), { block, states });
    writes.push({ ...p, block, states });
  };
  const world = {
    runCommand: async () => ({
      statusCode: -1,
      statusMessage: "test does not need chunks",
    }),
    blockQueryOp: async (args) =>
      args.op === "describe"
        ? {
            statusCode: 0,
            statusMessage: "",
            data: { example: { states: defaults[args.blockType!] ?? {} } },
          }
        : {
            statusCode: 0,
            statusMessage: "",
            data: {
              blocks: (args.locations ?? []).map((p) => ({
                ...p,
                ...(unknown.has(key(p))
                  ? { block: null, loaded: false, states: {} }
                  : {
                      ...(blocks.get(key(p)) ?? {
                        block: "minecraft:air",
                        states: {},
                      }),
                      loaded: true,
                    }),
              })),
            },
          },
    setBlock,
    fillBlocks: async (from, to, block, options) => {
      let count = 0;
      for (let y = from.y; y <= to.y; y++)
        for (let z = from.z; z <= to.z; z++)
          for (let x = from.x; x <= to.x; x++) {
            await setBlock({ x, y, z }, block, options);
            count++;
          }
      return count;
    },
  } satisfies Partial<World> as unknown as World;
  const batches: BlockWriteOperation[][] = [];
  if (batched) {
    world.writeBlocks = async (operations, options) => {
      expect(options?.stopOnError).toBe(false);
      batches.push(operations);
      const receipts: BlockWriteReceipt[] = [];
      for (const operation of operations) {
        try {
          const placed = await world.fillBlocks(
            operation.from,
            operation.to,
            operation.blockId,
            operation.states ? { states: operation.states } : undefined
          );
          receipts.push({ success: true, placed });
        } catch (error) {
          receipts.push({ success: false, error: String(error) });
        }
      }
      return receipts;
    };
  }
  const schematic = new SchematicTool();
  schematic.setWorld(world);
  return { blocks, writes, unknown, schematic, batches, world, defaults };
}

describe("stateful schematic capture and placement", () => {
  test.each([
    ["none", "none"],
    ["inner_left", "inner_right"],
    ["inner_right", "inner_left"],
    ["outer_left", "outer_right"],
    ["outer_right", "outer_left"],
  ])(
    "stair corner %s rotates relative to facing and mirrors to %s",
    (corner, mirrored) => {
      for (const rotation of [0, 90, 180, 270] as const) {
        expect(
          transformStates(
            "minecraft:oak_stairs",
            { "minecraft:corner": corner },
            { rotation }
          )["minecraft:corner"]
        ).toBe(corner);
        for (const mirror of ["x", "z"] as const)
          expect(
            transformStates(
              "minecraft:oak_stairs",
              { "minecraft:corner": corner },
              { rotation, mirror }
            )["minecraft:corner"]
          ).toBe(mirrored);
      }
    }
  );
  test("plan previews the final overlay and bounded work without any writes", async () => {
    const f = fixture();
    const result = await f.schematic.execute({
      action: "plan",
      regions: [
        { x: 0, y: 64, z: 0, x2: 1, block: "stone" },
        { x: 0, y: 64, z: 0, block: "dirt" },
      ],
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      expandedCells: 3,
      overlapCells: 1,
      uniqueCells: 2,
      fillOps: 2,
      preview: { rows: ["01"] },
      worldValidated: false,
    });
    expect(f.writes).toHaveLength(0);
  });

  test("solid boxes stay exact through bounded splitting and clipped preview", async () => {
    const f = fixture();
    const origin = { x: -120, y: -64, z: 30 };
    const plan = await f.schematic.execute({
      action: "plan",
      origin,
      regions: [{ x: 99, x2: 0, y: 99, y2: 0, z: 99, z2: 0, block: "stone" }],
    });
    const rle = await f.schematic.execute({
      action: "plan",
      origin,
      size: [100, 100, 100],
      palette: ["stone"],
      voxels: [[1_000_000, 0]],
    });
    expect(plan.success).toBe(true);
    expect(plan.data).toEqual(rle.data);
    expect(plan.data).toMatchObject({
      bounds: {
        minX: -120,
        maxX: -21,
        minY: -64,
        maxY: 35,
        minZ: 30,
        maxZ: 129,
      },
      expandedCells: 1_000_000,
      uniqueCells: 1_000_000,
      overlapCells: 0,
      fillOps: 32,
      preview: {
        origin,
        rows: Array.from({ length: 32 }, () => "0".repeat(32)),
        truncated: true,
      },
    });
    expect(f.writes).toHaveLength(0);
  });

  test("multi-run layers retain the same bounded plan as boxes", async () => {
    const f = fixture();
    const layered = await f.schematic.execute({
      action: "plan",
      size: [100, 100, 100],
      palette: ["stone", "dirt"],
      voxels: [
        [100_000, 0],
        [400_000, 0],
        [500_000, 1],
      ],
    });
    const boxes = await f.schematic.execute({
      action: "plan",
      regions: [
        { x: 0, y: 0, z: 0, x2: 99, y2: 49, z2: 99, block: "stone" },
        { x: 0, y: 50, z: 0, x2: 99, y2: 99, z2: 99, block: "dirt" },
      ],
    });
    expect(layered.success).toBe(true);
    expect(layered.data).toEqual(boxes.data);
    expect(layered.data).toMatchObject({ uniqueCells: 1_000_000, fillOps: 32 });
  });

  test("RLE partial rows and layers match the fragmented grid across skips, aliases and rotations", async () => {
    for (const rotation of [0, 90, 180, 270] as const) {
      const compact = fixture(true),
        expanded = fixture(true);
      const input = {
        origin: { x: -23, y: 45, z: 7 },
        size: [7, 5, 4],
        palette: ["skip", "oak_log", "oak_log", "air"],
        paletteStates: [{}, {}, { pillar_axis: "y" }, {}],
        air_mode: "place" as const,
        transform: { rotation, mirror: "x" as const },
      };
      const voxels = [
        [3, 0],
        [65, 1],
        [7, 2],
        [13, 3],
        [2, 0],
        [50, 2],
      ];
      const singles = voxels.flatMap(([n, id]) =>
        Array.from({ length: n! }, () => [1, id!])
      );
      const plan = await expanded.schematic.execute({
        ...input,
        action: "plan",
        voxels: singles,
      });
      const reference = await compact.schematic.execute({
        ...input,
        action: "plan",
        voxels,
      });
      expect(plan.success).toBe(true);
      expect(plan.data).toEqual(reference.data);
      expect(expanded.batches).toHaveLength(0);
      const first = await compact.schematic.execute({ ...input, voxels });
      const second = await expanded.schematic.execute({
        ...input,
        voxels: singles,
      });
      expect(first.success).toBe(true);
      expect(second.success).toBe(true);
      expect(compact.blocks.size).toBe(135);
      expect(compact.blocks).toEqual(expanded.blocks);
      expect(compact.batches).toEqual(expanded.batches);
    }
  });

  test("fragmented grids preserve exact greedy writes for rectangular and one-cell-wide transforms", async () => {
    for (const [sx, sy, sz] of [
      [1, 2, 11],
      [9, 3, 1],
      [8, 3, 5],
    ] as const) {
      const origin = { x: -17, y: 61, z: 23 };
      const bounds = {
        min: origin,
        max: {
          x: origin.x + sx - 1,
          y: origin.y + sy - 1,
          z: origin.z + sz - 1,
        },
      };
      const palette = ["skip", "stone", "dirt", "minecraft:stone", "air"];
      const voxels = Array.from({ length: sx * sy * sz }, (_, i) => [
        1,
        (i * 7 + Math.floor(i / 3)) % palette.length,
      ]);
      for (const rotation of [0, 90, 180, 270] as const)
        for (const mirror of [undefined, "x", "z"] as const) {
          const transform = { rotation, ...(mirror ? { mirror } : {}) };
          const expected = new Map<string, Pos[]>();
          for (const [i, pair] of voxels.entries()) {
            const raw = palette[pair[1]!]!;
            if (raw === "skip" || raw === "air") continue;
            const block = raw.startsWith("minecraft:")
              ? raw
              : "minecraft:" + raw;
            if (!expected.has(block)) expected.set(block, []);
            expected.get(block)!.push(
              transformPosition(
                {
                  x: origin.x + (i % sx),
                  y: origin.y + Math.floor(i / (sx * sz)),
                  z: origin.z + (Math.floor(i / sx) % sz),
                },
                bounds,
                transform
              )
            );
          }
          const f = fixture(true);
          const result = await f.schematic.execute({
            size: [sx, sy, sz],
            palette,
            origin,
            transform,
            voxels,
          });
          expect(result.success).toBe(true);
          expect(f.batches.flat()).toEqual(
            [...expected].flatMap(([blockId, points]) =>
              optimizeBlocks(points).rectangles.map((rect) => ({
                ...rect,
                blockId,
                states: {},
              }))
            )
          );
        }
    }
  });

  test("fragmented placement rejects rotated coordinates beyond the world before writing", async () => {
    const f = fixture(true);
    const result = await f.schematic.execute({
      size: [1, 1, 2],
      origin: { x: 30_000_000 },
      voxels: [
        [1, 0],
        [1, 1],
      ],
      palette: ["stone", "dirt"],
      transform: { rotation: 90 },
    });
    expect(result.success).toBe(false);
    expect(result.message).toContain("beyond the world");
    expect(f.batches).toHaveLength(0);
  });

  test("large nested overlays preserve insertion order, gaps and exact split volumes", async () => {
    const f = fixture();
    const regions = [
      { x: 0, y: 0, z: 0, x2: 99, y2: 99, z2: 99, block: "stone" },
      { x: 9, y: 99, z: 9, x2: 0, y2: 90, z2: 0, block: "dirt" },
      { x: 0, y: 99, z: 0, block: "stone" },
      { x: 2000, y: 64, z: 0, block: "air" },
    ];
    const plan = await f.schematic.execute({ action: "plan", regions });
    expect(plan.data).toMatchObject({
      expandedCells: 1_001_002,
      overlapCells: 1_001,
      uniqueCells: 1_000_001,
      perBlock: [
        { block: "minecraft:stone", requested: 999_001 },
        { block: "minecraft:dirt", requested: 999 },
        { block: "minecraft:air", requested: 1 },
      ],
    });
    expect((plan.data as { preview: { rows: string[] } }).preview.rows[0]).toBe(
      "0" + "1".repeat(9) + "0".repeat(22)
    );
    const writes: BlockWriteOperation[] = [];
    f.world.writeBlocks = async (operations) => {
      writes.push(...operations);
      return operations.map(({ from, to }) => {
        const placed =
          (to.x - from.x + 1) * (to.y - from.y + 1) * (to.z - from.z + 1);
        expect(placed).toBeGreaterThan(0);
        expect(placed).toBeLessThanOrEqual(32768);
        return { success: true, placed };
      });
    };
    const placed = await f.schematic.execute({ regions });
    expect(placed.success).toBe(true);
    expect(placed.data).toMatchObject({
      requestedTotal: 1_000_001,
      placedTotal: 1_000_001,
    });
    for (const [i, { from, to }] of writes.entries()) {
      expect(to.x <= 99 || (from.x === 2000 && to.x === 2000)).toBe(true);
      for (const other of writes.slice(0, i))
        expect(
          from.x > other.to.x ||
            from.y > other.to.y ||
            from.z > other.to.z ||
            to.x < other.from.x ||
            to.y < other.from.y ||
            to.z < other.from.z
        ).toBe(true);
    }
  });

  test("transformed boxes preview the highest face and preserve states and placement", async () => {
    const f = fixture();
    const args = {
      origin: { x: 10, y: 60, z: -5 },
      transform: { rotation: 90 as const, mirror: "x" as const },
      regions: [
        { x: 3, x2: 0, y: 0, z: 0, z2: 2, block: "stone" },
        {
          x: 1,
          x2: 2,
          y: 1,
          z: 0,
          z2: 1,
          block: "oak_log",
          states: { pillar_axis: "x" },
        },
      ],
    };
    const plan = await f.schematic.execute({ ...args, action: "plan" });
    expect(plan.data).toMatchObject({
      preview: { rows: ["000", "011", "011", "000"] },
      uniqueCells: 16,
      fillOps: 2,
    });
    const result = await f.schematic.execute(args);
    expect(result.success).toBe(true);
    expect(f.writes).toHaveLength(16);
    expect(f.blocks.get("11,61,-4")).toEqual({
      block: "minecraft:oak_log",
      states: { pillar_axis: "z" },
    });
  });

  test("default lookups are bounded, distinct and scoped to a connected world", async () => {
    const f = fixture();
    const calls: string[] = [];
    let active = 0,
      peak = 0;
    const original = f.world.blockQueryOp.bind(f.world);
    f.world.blockQueryOp = async (args) => {
      calls.push(args.blockType!);
      active++;
      peak = Math.max(active, peak);
      await Promise.resolve();
      active--;
      return original(args);
    };
    const regions = [
      "oak_log",
      "stone",
      "dirt",
      "air",
      "glass",
      "sand",
      "oak_log",
    ].map((block, x) => ({
      x,
      y: 64,
      z: 0,
      block,
      ...(x === 6 ? { states: { pillar_axis: "x" } } : {}),
    }));
    for (let i = 0; i < 2; i++) {
      const result = await f.schematic.execute({
        action: "plan",
        transform: { rotation: 90 },
        regions,
      });
      expect(result.success).toBe(true);
    }
    expect(peak).toBe(6);
    expect(calls).toHaveLength(6);
    f.schematic.setWorld(null);
    f.schematic.setWorld(f.world);
    expect(
      (
        await f.schematic.execute({
          action: "plan",
          transform: { rotation: 90 },
          regions,
        })
      ).success
    ).toBe(true);
    expect(calls).toHaveLength(12);
    expect(calls.filter((b) => b === "minecraft:oak_log")).toHaveLength(2);
    expect(f.writes).toHaveLength(0);
  });

  test("RLE-only capture omits geometry and round trips states, skips and explicit air", async () => {
    const f = fixture();
    f.blocks.set("0,64,0", {
      block: "minecraft:oak_log",
      states: { pillar_axis: "x" },
    });
    f.blocks.set("1,64,0", { block: "minecraft:dirt", states: {} });
    const capture = await f.schematic.execute({
      action: "capture",
      format: "rle",
      palette: ["oak_log", "air"],
      bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 2, y: 64, z: 0 } },
    });
    expect(capture.success).toBe(true);
    const exported = (capture.data as { result: Record<string, unknown> })
      .result;
    expect(exported).toMatchObject({
      palette: ["", "minecraft:oak_log", "minecraft:air"],
      paletteStates: [{}, { pillar_axis: "x" }, {}],
      voxels: [
        [1, 1],
        [1, 0],
        [1, 2],
      ],
      regionsTruncated: true,
      cellsTruncated: true,
    });
    expect(exported).not.toHaveProperty("regions");
    expect(exported).not.toHaveProperty("cells");
    const placement = await f.schematic.execute({
      ...exported,
      origin: { x: 10, y: 64, z: 0 },
    });
    expect(placement.success).toBe(true);
    expect(f.blocks.get("10,64,0")).toEqual(f.blocks.get("0,64,0"));
    expect(f.blocks.has("11,64,0")).toBe(false);
    expect(f.blocks.get("12,64,0")?.block).toBe("minecraft:air");
  });

  test("clockwise transforms rotate coordinates, defaults, axes and cardinals together", async () => {
    const f = fixture();
    const result = await f.schematic.execute({
      origin: { x: 10, y: 64, z: 20 },
      transform: { rotation: 90 },
      regions: [
        {
          x: 0,
          y: 0,
          z: 0,
          block: "oak_stairs",
          states: { upside_down_bit: true },
        },
        { x: 1, y: 0, z: 0, block: "oak_log", states: { pillar_axis: "x" } },
        { x: 0, y: 0, z: 1, block: "chest" },
      ],
    });
    expect(result.success).toBe(true);
    expect(f.blocks.get("11,64,20")).toEqual({
      block: "minecraft:oak_stairs",
      states: { weirdo_direction: 2, upside_down_bit: true },
    });
    expect(f.blocks.get("11,64,21")).toEqual({
      block: "minecraft:oak_log",
      states: { pillar_axis: "z" },
    });
    expect(f.blocks.get("10,64,20")).toEqual({
      block: "minecraft:chest",
      states: { "minecraft:cardinal_direction": "east" },
    });
  });

  test("mirrored doors flip hinge and rotate both halves while preserving support order", async () => {
    const f = fixture(true);
    const result = await f.schematic.execute({
      transform: { mirror: "x", rotation: 90 },
      regions: [
        {
          x: 0,
          y: 65,
          z: 0,
          block: "wooden_door",
          states: { upper_block_bit: true },
        },
        { x: 0, y: 64, z: 0, block: "wooden_door" },
      ],
    });
    expect(result.success).toBe(true);
    for (const y of [64, 65])
      expect(f.blocks.get(`0,${y},0`)?.states).toEqual({
        direction: 3,
        door_hinge_bit: true,
        open_bit: false,
        upper_block_bit: y === 65,
      });
    expect(f.writes.map((point) => point.y)).toEqual([64, 65]);
  });
  test.each([
    [{ direction: 1 }, 0, "south"],
    [{ "minecraft:cardinal_direction": "north" }, 3, "east"],
  ] as const)(
    "modern door aliases resolve partial overrides before transforming %j",
    async (states, direction, cardinal) => {
      const f = fixture();
      f.defaults["minecraft:wooden_door"]!["minecraft:cardinal_direction"] =
        "south";
      const result = await f.schematic.execute({
        transform: { mirror: "x", rotation: 90 },
        regions: [{ x: 0, y: 64, z: 0, block: "wooden_door", states }],
      });
      expect(result.success).toBe(true);
      expect(f.blocks.get("0,64,0")?.states).toMatchObject({
        direction,
        "minecraft:cardinal_direction": cardinal,
        door_hinge_bit: true,
      });
    }
  );
  // As the game itself pairs them.
  const slab = { top_slot_bit: false, "minecraft:vertical_half": "bottom" };
  const chest = {
    facing_direction: 2,
    "minecraft:cardinal_direction": "north",
  };
  const observer = {
    facing_direction: 0,
    "minecraft:facing_direction": "down",
  };
  const gate = {
    direction: 0,
    "minecraft:cardinal_direction": "south",
    in_wall_bit: false,
    open_bit: false,
  };
  test.each([
    ["oak_slab", slab, { "minecraft:vertical_half": "top" }, [true, "top"]],
    ["oak_slab", slab, { top_slot_bit: true }, [true, "top"]],
    ["oak_slab", slab, {}, [false, "bottom"]],
    ["chest", chest, {}, [5, "east"]],
    ["chest", chest, { facing_direction: 4 }, [2, "north"]],
    ["chest", chest, { "minecraft:cardinal_direction": "west" }, [2, "north"]],
    ["observer", observer, { facing_direction: 1 }, [1, "up"]],
    [
      "observer",
      observer,
      { "minecraft:facing_direction": "south" },
      [4, "west"],
    ],
    ["fence_gate", gate, {}, [1, "west"]],
    ["fence_gate", gate, { direction: 3 }, [0, "south"]],
    [
      "fence_gate",
      gate,
      { "minecraft:cardinal_direction": "north" },
      [3, "east"],
    ],
  ] as const)(
    "both names of a state on %s agree after a quarter turn",
    async (block, defaults, states, [legacy, modern]) => {
      const f = fixture();
      f.defaults[`minecraft:${block}`] = defaults;
      const [legacyName, modernName] = Object.keys(defaults);
      const result = await f.schematic.execute({
        transform: { rotation: 90 },
        regions: [{ x: 0, y: 64, z: 0, block, states }],
      });
      expect(result.message).toContain("1/1 blocks");
      expect(f.blocks.get("0,64,0")?.states).toEqual({
        ...defaults,
        [legacyName!]: legacy,
        [modernName!]: modern,
      });
    }
  );

  test.each([
    ["chest", chest, { "minecraft:cardinal_direction": "constructor" }],
    ["chest", chest, { "minecraft:cardinal_direction": "up" }],
    ["chest", chest, { facing_direction: 0 }],
    [
      "chest",
      { "minecraft:cardinal_direction": "north" },
      { "minecraft:cardinal_direction": "constructor" },
    ],
    [
      "oak_stairs",
      { "minecraft:corner": "none" },
      { "minecraft:corner": "constructor" },
    ],
    [
      "oak_slab",
      slab,
      { top_slot_bit: true, "minecraft:vertical_half": "bottom" },
    ],
  ])(
    "a state value without a meaning on %s stops the placement: %j",
    async (block, defaults, states) => {
      const f = fixture();
      f.defaults[`minecraft:${block}`] = defaults as unknown as States;
      const result = await f.schematic.execute({
        transform: { rotation: 90 },
        regions: [
          {
            x: 0,
            y: 64,
            z: 0,
            block,
            states: states as unknown as States,
          },
        ],
      });
      expect(result.success).toBe(false);
      expect(result.message).toMatch(/Unsupported|Conflicting/);
      expect(f.writes).toHaveLength(0);
    }
  );
  test("conflicting explicit door aliases reject the whole plan before earlier material writes", async () => {
    const f = fixture();
    f.defaults["minecraft:wooden_door"]!["minecraft:cardinal_direction"] =
      "south";
    const result = await f.schematic.execute({
      transform: { rotation: 90 },
      regions: [
        { x: 0, y: 64, z: 0, block: "stone" },
        {
          x: 1,
          y: 64,
          z: 0,
          block: "wooden_door",
          states: { direction: 0, "minecraft:cardinal_direction": "east" },
        },
      ],
    });
    expect(result.success).toBe(false);
    expect(result.message).toContain("Conflicting direction");
    expect(f.writes).toHaveLength(0);
  });

  test("unsupported default orientation is rejected before any earlier material is placed", async () => {
    const f = fixture();
    const result = await f.schematic.execute({
      transform: { rotation: 90 },
      regions: [
        { x: 0, y: 64, z: 0, block: "stone" },
        { x: 1, y: 64, z: 0, block: "rail" },
      ],
    });
    expect(result.success).toBe(false);
    expect(result.message).toContain("rail_direction");
    expect(f.writes).toHaveLength(0);
  });
  test("default-equivalent state groups merge without losing either cell", async () => {
    const f = fixture();
    const result = await f.schematic.execute({
      transform: { rotation: 90 },
      regions: [
        { x: 0, y: 64, z: 0, block: "oak_log" },
        { x: 1, y: 64, z: 0, block: "oak_log", states: { pillar_axis: "y" } },
      ],
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ requestedTotal: 2 });
    expect(f.blocks.get("0,64,0")).toEqual({
      block: "minecraft:oak_log",
      states: { pillar_axis: "y" },
    });
    expect(f.blocks.get("0,64,1")).toEqual(f.blocks.get("0,64,0"));
  });
  test("cancellation after an acknowledged batch retains counts and never reports not_started", async () => {
    const f = fixture();
    const controller = new AbortController();
    let dispatches = 0;
    f.world.writeBlocks = async (operations) => {
      dispatches++;
      controller.abort();
      return operations.map(() => ({ success: true, placed: 1 }));
    };
    const result = await agentContext.run(
      {
        controllerKey: "cancel",
        agentId: "",
        initialized: true,
        closed: false,
        signal: controller.signal,
      },
      () =>
        f.schematic.execute({
          regions: Array.from({ length: 65 }, (_, i) => ({
            x: i * 2,
            y: 64,
            z: 0,
            block: "stone",
          })),
        })
    );
    expect(dispatches).toBe(1);
    expect(result).toMatchObject({
      success: false,
      outcome: "cancelled",
      retryable: false,
    });
    expect(result.data).toMatchObject({ placedTotal: 64, requestedTotal: 65 });
  });
  test("legacy individual writes preserve acknowledged prefix and operation receipt on uncertain transport", async () => {
    const f = fixture();
    let dispatches = 0;
    f.world.setBlock = async () => {
      dispatches++;
      if (dispatches === 2)
        throw new PackTaskError(
          "Lost acknowledgment",
          "unknown",
          "TIMEOUT",
          "receipt-123"
        );
    };
    const sequence = new SequenceTool();
    sequence.setToolRegistry(new Map([["schematic", f.schematic]]));
    const result = await sequence.execute({
      steps: [
        {
          tool: "schematic",
          arguments: {
            regions: [0, 2, 4].map((x) => ({ x, y: 64, z: 0, block: "stone" })),
          },
          on_error: "retry",
          retry_count: 2,
        },
      ],
    });
    expect(dispatches).toBe(2);
    expect(result).toMatchObject({
      success: false,
      outcome: "unknown",
      retryable: false,
    });
    expect(result.data).toMatchObject({
      results: [{ data: { placedTotal: 1, requestedTotal: 3 } }],
    });
    expect(result.data).toMatchObject({
      results: [
        {
          data: {
            failures: [
              {
                error: expect.stringContaining(
                  "minecraft://operations/receipt-123"
                ),
              },
            ],
          },
        },
      ],
    });
  });

  const checkpointBounds = {
    min: { x: 0, y: 64, z: 0 },
    max: { x: 1, y: 64, z: 0 },
  };
  async function checkpoint(f: ReturnType<typeof fixture>): Promise<string> {
    const result = await f.schematic.execute({
      action: "checkpoint",
      bounds: checkpointBounds,
    });
    expect(result.success).toBe(true);
    return (result.data as { checkpoint_id: string }).checkpoint_id;
  }
  test("tracked placement verifies its baseline and abort restore preserves intervening edits", async () => {
    const f = fixture();
    f.blocks.set("0,64,0", { block: "minecraft:dirt", states: {} });
    const id = await checkpoint(f);
    const placed = await f.schematic.execute({
      checkpoint_id: id,
      regions: [{ x: 0, y: 64, z: 0, block: "stone" }],
    });
    expect(placed.data).toMatchObject({ checkpointVerified: true });
    f.blocks.set("1,64,0", { block: "minecraft:diamond_block", states: {} });
    const before = f.writes.length;
    const aborted = await f.schematic.execute({
      action: "restore",
      checkpoint_id: id,
      conflict_policy: "abort",
    });
    expect(aborted).toMatchObject({ success: false, outcome: "not_started" });
    expect(aborted.data).toMatchObject({ conflictCount: 1 });
    expect(f.writes).toHaveLength(before);
    const restored = await f.schematic.execute({
      action: "restore",
      checkpoint_id: id,
      conflict_policy: "overwrite",
    });
    expect(restored.success).toBe(true);
    expect(f.blocks.get("0,64,0")?.block).toBe("minecraft:dirt");
    expect(f.blocks.get("1,64,0")?.block).toBe("minecraft:air");
  });
  test("restore skips untouched permutations, verifies the entire grid and writes nothing on repeat", async () => {
    const f = fixture();
    f.blocks.set("0,64,0", {
      block: "minecraft:oak_log",
      states: { pillar_axis: "x" },
    });
    f.blocks.set("1,64,0", {
      block: "minecraft:oak_log",
      states: { pillar_axis: "z" },
    });
    const id = await checkpoint(f);
    f.blocks.set("0,64,0", {
      block: "minecraft:oak_log",
      states: { pillar_axis: "z" },
    });
    const request = {
      action: "restore",
      checkpoint_id: id,
      conflict_policy: "overwrite",
    } as const;
    const restored = await f.schematic.execute(request);
    expect(restored.data).toMatchObject({
      requestedTotal: 1,
      placedTotal: 1,
      conflictCount: 1,
      verified: true,
    });
    expect(f.writes).toEqual([
      {
        x: 0,
        y: 64,
        z: 0,
        block: "minecraft:oak_log",
        states: { pillar_axis: "x" },
      },
    ]);
    expect(
      (await f.schematic.execute({ ...request, conflict_policy: "abort" })).data
    ).toMatchObject({ requestedTotal: 0, fillOps: 0, verified: true });
    expect(f.writes).toHaveLength(1);
    const original = f.world.setBlock.bind(f.world);
    f.world.setBlock = async (...args) => {
      await original(...args);
      f.blocks.set("1,64,0", { block: "minecraft:gold_block", states: {} });
    };
    f.blocks.delete("0,64,0");
    expect(await f.schematic.execute(request)).toMatchObject({
      success: false,
      outcome: "partial",
    });
  });
  test("restoring one door half also replaces its partner in order, leaving other columns untouched", async () => {
    const f = fixture();
    for (const y of [64, 65])
      f.blocks.set("0," + y + ",0", {
        block: "minecraft:wooden_door",
        states: { upper_block_bit: y === 65 },
      });
    const cp = await f.schematic.execute({
      action: "checkpoint",
      bounds: { ...checkpointBounds, max: { x: 1, y: 65, z: 0 } },
    });
    f.blocks.delete("0,64,0");
    const restored = await f.schematic.execute({
      action: "restore",
      checkpoint_id: (cp.data as { checkpoint_id: string }).checkpoint_id,
      conflict_policy: "overwrite",
    });
    expect(restored.data).toMatchObject({ requestedTotal: 2, verified: true });
    expect(f.writes.map((p) => [p.x, p.y])).toEqual([
      [0, 64],
      [0, 65],
    ]);
  });
  test("restore places a west-facing bed foot before its head when support changes", async () => {
    const f = fixture();
    for (const x of [0, 1]) {
      f.blocks.set(x + ",64,0", { block: "minecraft:stone", states: {} });
      f.blocks.set(x + ",65,0", {
        block: "minecraft:bed",
        states: { head_piece_bit: x === 0, direction: 1 },
      });
    }
    const cp = await f.schematic.execute({
      action: "checkpoint",
      bounds: { ...checkpointBounds, max: { x: 1, y: 65, z: 0 } },
    });
    f.blocks.delete("0,64,0");
    const restored = await f.schematic.execute({
      action: "restore",
      checkpoint_id: (cp.data as { checkpoint_id: string }).checkpoint_id,
      conflict_policy: "overwrite",
    });
    expect(restored.data).toMatchObject({ requestedTotal: 3, verified: true });
    expect(f.writes.map((p) => [p.x, p.y])).toEqual([
      [0, 64],
      [1, 65],
      [0, 65],
    ]);
  });
  test("checkpoint baseline rejects a concurrent edit during post-write readback", async () => {
    const f = fixture();
    const id = await checkpoint(f);
    const original = f.world.setBlock.bind(f.world);
    f.world.setBlock = async (...args) => {
      await original(...args);
      f.blocks.set("0,64,0", { block: "minecraft:diamond_block", states: {} });
    };
    const result = await f.schematic.execute({
      checkpoint_id: id,
      regions: [{ x: 0, y: 64, z: 0, block: "stone" }],
    });
    expect(result).toMatchObject({
      success: false,
      outcome: "partial",
      retryable: false,
    });
    expect(result.message).toContain("verification did not match");
    expect(
      (
        await f.schematic.execute({
          action: "restore",
          checkpoint_id: id,
          conflict_policy: "abort",
        })
      ).success
    ).toBe(false);
  });
  test("checkpoint scopes follow authenticated principal and handles invalidate on rebind", async () => {
    const f = fixture();
    const context = (principal: string) => ({
      controllerKey: "same-controller",
      agentId: "",
      initialized: true,
      closed: false,
      access: { role: "admin" as const, principal },
    });
    const id = await agentContext.run(context("alice"), () => checkpoint(f));
    const denied = await agentContext.run(context("bob"), () =>
      f.schematic.execute({
        action: "restore",
        checkpoint_id: id,
        conflict_policy: "overwrite",
      })
    );
    expect(denied.success).toBe(false);
    expect(f.writes).toHaveLength(0);
    f.schematic.setWorld(null);
    f.schematic.setWorld(f.world);
    const stale = await agentContext.run(context("alice"), () =>
      f.schematic.execute({
        action: "restore",
        checkpoint_id: id,
        conflict_policy: "overwrite",
      })
    );
    expect(stale.success).toBe(false);
  });
  for (const action of ["checkpoint", "restore", "place"] as const) {
    test(`${action} detects disconnect/reconnect to the same adapter during a pending read`, async () => {
      const f = fixture();
      const id = action === "restore" ? await checkpoint(f) : undefined;
      const original = f.world.blockQueryOp.bind(f.world);
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pending = new Promise<void>((resolve) => {
        started = resolve;
      });
      let paused = false;
      f.world.blockQueryOp = async (args) => {
        if (!paused && args.op === (action === "place" ? "describe" : "scan")) {
          paused = true;
          started();
          await gate;
        }
        return original(args);
      };
      const request =
        action === "checkpoint"
          ? { action, bounds: checkpointBounds }
          : action === "restore"
            ? {
                action,
                checkpoint_id: id!,
                conflict_policy: "overwrite" as const,
              }
            : {
                action,
                transform: { rotation: 90 as const },
                regions: [{ x: 0, y: 64, z: 0, block: "stone" }],
              };
      const running = f.schematic.execute(request);
      await pending;
      f.schematic.setWorld(null);
      f.schematic.setWorld(f.world);
      release();
      const result = await running;
      expect(result.success).toBe(false);
      expect(result.message).toContain("World changed");
      expect(f.writes).toHaveLength(0);
    });
  }
  test("reconnect between placement batches stops subsequent writes to the same adapter", async () => {
    const f = fixture();
    let dispatches = 0;
    f.world.writeBlocks = async (operations) => {
      dispatches++;
      f.schematic.setWorld(null);
      f.schematic.setWorld(f.world);
      return operations.map(() => ({ success: true, placed: 1 }));
    };
    const result = await f.schematic.execute({
      regions: Array.from({ length: 65 }, (_, i) => ({
        x: i * 2,
        y: 64,
        z: 0,
        block: "stone",
      })),
    });
    expect(dispatches).toBe(1);
    expect(result).toMatchObject({
      success: false,
      outcome: "unknown",
      retryable: false,
    });
    expect(result.data).toMatchObject({ placedTotal: 64 });
  });
  test("legacy individual writes also stop on reconnect within one batch", async () => {
    const f = fixture();
    let dispatches = 0;
    f.world.setBlock = async () => {
      dispatches++;
      f.schematic.setWorld(null);
      f.schematic.setWorld(f.world);
    };
    const result = await f.schematic.execute({
      regions: [0, 2].map((x) => ({ x, y: 64, z: 0, block: "stone" })),
    });
    expect(dispatches).toBe(1);
    expect(result).toMatchObject({
      success: false,
      outcome: "unknown",
      retryable: false,
    });
    expect(result.data).toMatchObject({ placedTotal: 1, requestedTotal: 2 });
  });
  test("checkpoint cache enforces retention capacity and expiration", () => {
    const store = new SchematicCheckpoints();
    const observation = {
      indices: new Uint16Array(32768),
    } as PackedVolume;
    const entries = Array.from({ length: 4 }, () =>
      store.create(observation, 300)
    );
    expect(() => store.create(observation, 300)).toThrow("capacity");
    entries[0]!.expiresAt = Date.now() - 1;
    expect(() => store.get(entries[0]!.id)).toThrow("expired");
    expect(store.create(observation, 300).id).toBeString();
  });
  const invalidPlans: Array<[string, Record<string, unknown>]> = [
    ["missing representation", {}],
    ["short RLE", { palette: ["stone"], size: [2, 1, 1], voxels: [[1, 0]] }],
    ["long RLE", { palette: ["stone"], size: [1, 1, 1], voxels: [[2, 0]] }],
    [
      "invalid palette index",
      { palette: ["stone"], size: [1, 1, 1], voxels: [[1, 1]] },
    ],
    [
      "negative RLE count",
      {
        palette: ["stone"],
        size: [1, 1, 1],
        voxels: [
          [-1, 0],
          [2, 0],
        ],
      },
    ],
    [
      "extra tuple element",
      { palette: ["stone"], size: [1, 1, 1, 1], voxels: [[1, 0]] },
    ],
    [
      "fractional coordinate",
      { regions: [{ x: 0.5, y: 64, z: 0, block: "stone" }] },
    ],
    [
      "invalid typed state",
      {
        regions: [{ x: 0, y: 64, z: 0, block: "stone", states: { bogus: {} } }],
      },
    ],
    [
      "out of bounds after origin",
      { origin: { y: 319 }, regions: [{ x: 0, y: 1, z: 0, block: "stone" }] },
    ],
    [
      "an edge beyond the world",
      {
        origin: { x: 30_000_000 },
        size: [2, 1, 1],
        voxels: [[2, 0]],
        palette: ["stone"],
      },
    ],
    [
      "unsafe sum",
      {
        origin: { x: Number.MAX_SAFE_INTEGER },
        regions: [{ x: 1, y: 64, z: 0, block: "stone" }],
      },
    ],
    [
      "unbounded region",
      {
        regions: [
          {
            x: 0,
            y: -64,
            z: 0,
            x2: 1000000,
            y2: 319,
            z2: 1000000,
            block: "stone",
          },
        ],
      },
    ],
    [
      "aggregate region limit",
      {
        regions: [0, 1].map(() => ({
          x: 0,
          y: 64,
          z: 0,
          x2: 1000000,
          block: "stone",
        })),
      },
    ],
    [
      "missing state entry",
      {
        palette: ["stone", "dirt"],
        paletteStates: [{}],
        size: [1, 1, 1],
        voxels: [[1, 0]],
      },
    ],
    [
      "mixed representations",
      {
        regions: [{ x: 0, y: 64, z: 0, block: "stone" }],
        palette: ["dirt"],
        size: [1, 1, 1],
        voxels: [[1, 0]],
      },
    ],
    [
      "unknown field",
      { regions: [{ x: 0, y: 64, z: 0, block: "stone", typo: true }] },
    ],
  ];
  test.each(invalidPlans)(
    "%s fails whole-sequence preflight before earlier writes",
    async (_label, input) => {
      const f = fixture();
      const sequence = new SequenceTool();
      sequence.setToolRegistry(new Map([["schematic", f.schematic]]));
      const first = {
        regions: [{ x: 10, y: 64, z: 0, block: "diamond_block" }],
      };
      const result = await sequence.execute({
        steps: [
          { tool: "schematic", arguments: first },
          { tool: "schematic", arguments: input },
        ],
      });
      expect(result.success).toBe(false);
      expect(result.message).toContain("Invalid schematic step");
      expect(f.writes).toHaveLength(0);
      expect((await f.schematic.execute(input)).success).toBe(false);
      expect(f.writes).toHaveLength(0);
    }
  );

  test("overlapping regions resolve last-region-wins before material grouping", async () => {
    const f = fixture();
    const result = await f.schematic.execute({
      regions: [
        { x: 2, x2: 0, y: 64, z: 0, block: "stone" },
        { x: 0, x2: 1, y: 64, z: 0, block: "dirt" },
        { x: 0, y: 64, z: 0, block: "stone" },
      ],
    });
    expect(result.success).toBe(true);
    expect([0, 1, 2].map((x) => f.blocks.get(`${x},64,0`)?.block)).toEqual([
      "minecraft:stone",
      "minecraft:dirt",
      "minecraft:stone",
    ]);
    expect(result.data).toMatchObject({
      requestedTotal: 3,
      placedTotal: 3,
      missing: 0,
    });
    expect(f.writes).toHaveLength(3);
  });

  test("capture round trips use full RLE despite truncated advisory regions", async () => {
    const f = fixture();
    f.blocks.set("0,64,0", {
      block: "minecraft:oak_log",
      states: { pillar_axis: "x" },
    });
    f.blocks.set("1,64,0", { block: "minecraft:stone", states: {} });
    const capture = await f.schematic.execute({
      action: "capture",
      bounds: {
        min: { x: 0, y: 64, z: 0 },
        max: { x: 1, y: 64, z: 0 },
      },
    });
    const exported = (capture.data as { result: Record<string, unknown> })
      .result;
    const result = await f.schematic.execute({
      ...exported,
      origin: { x: 10, y: 64, z: 0 },
      regions: [],
      regionsTruncated: true,
    } as Parameters<SchematicTool["execute"]>[0]);
    expect(result.success).toBe(true);
    expect(f.blocks.get("10,64,0")).toEqual(f.blocks.get("0,64,0"));
    expect(f.blocks.get("11,64,0")).toEqual(f.blocks.get("1,64,0"));
  });

  for (const name of ["schematic", "build_shape"] as const) {
    test(`${name} unknown writes cannot be retried by a surrounding sequence`, async () => {
      const f = fixture();
      let dispatches = 0;
      f.world.writeBlocks = async () => {
        dispatches++;
        throw new Error("Lost acknowledgment");
      };
      const shape = new BuildShapeTool();
      shape.setWorld(f.world);
      const sequence = new SequenceTool();
      sequence.setToolRegistry(
        new Map([[name, name === "schematic" ? f.schematic : shape]])
      );
      const args =
        name === "schematic"
          ? { regions: [{ x: 0, y: 64, z: 0, block: "stone" }] }
          : {
              shape: "cube",
              params: {
                x1: 0,
                y1: 64,
                z1: 0,
                x2: 1,
                y2: 65,
                z2: 1,
                material: "stone",
              },
            };
      const result = await sequence.execute({
        steps: [
          { tool: name, arguments: args, on_error: "retry", retry_count: 2 },
        ],
      });
      expect(dispatches).toBe(1);
      expect(result).toMatchObject({
        success: false,
        outcome: "unknown",
        retryable: false,
      });
      expect(result.data).toMatchObject({
        results: [{ attempts: 1, outcome: "unknown", retryable: false }],
      });
    });
  }

  test("unacknowledged batches preserve prior counts without replaying a schematic", async () => {
    const f = fixture(true);
    const commands: string[] = [];
    f.world.runCommand = async (command) => {
      commands.push(command);
      return { statusCode: 0, statusMessage: "ok" };
    };
    f.world.blockQueryOp = async () => ({
      statusCode: 0,
      statusMessage: "ok",
      data: { loaded: true },
    });
    let calls = 0;
    f.world.writeBlocks = async (operations) => {
      calls++;
      if (calls === 2) throw new Error("Connection lost after dispatch");
      return operations.map(() => ({ success: true, placed: 1 }));
    };
    const result = await f.schematic.execute({
      regions: Array.from({ length: 65 }, (_, i) => ({
        x: i * 2,
        y: 64,
        z: i * 2,
        block: "stone",
      })),
    });
    expect(result.success).toBe(false);
    expect(result.data).toMatchObject({
      placedTotal: 64,
      requestedTotal: 65,
      placementUncertain: true,
    });
    expect(calls).toBe(2);
    expect(commands).toHaveLength(2);
    expect(commands[1]).toStartWith("tickingarea remove");
    expect(result.message).toContain("additional blocks may have been placed");
  });

  for (const form of ["voxels", "regions"] as const) {
    test(`${form} preserves stairs, logs, slabs, both door halves and known air`, async () => {
      const f = fixture(true);
      const source: Array<Pos & Block> = [
        {
          x: 10,
          y: 64,
          z: 20,
          block: "minecraft:oak_stairs",
          states: { weirdo_direction: 2, upside_down_bit: false },
        },
        {
          x: 11,
          y: 64,
          z: 20,
          block: "minecraft:oak_stairs",
          states: { upside_down_bit: false, weirdo_direction: 3 },
        },
        {
          x: 12,
          y: 64,
          z: 20,
          block: "minecraft:oak_log",
          states: { pillar_axis: "x" },
        },
        {
          x: 13,
          y: 64,
          z: 20,
          block: "minecraft:oak_slab",
          states: { "minecraft:vertical_half": "top" },
        },
        {
          x: 14,
          y: 64,
          z: 20,
          block: "minecraft:wooden_door",
          states: {
            upper_block_bit: false,
            direction: 1,
            door_hinge_bit: true,
            open_bit: false,
          },
        },
        {
          x: 14,
          y: 65,
          z: 20,
          block: "minecraft:wooden_door",
          states: {
            upper_block_bit: true,
            direction: 1,
            door_hinge_bit: true,
            open_bit: false,
          },
        },
      ];
      for (const p of source)
        f.blocks.set(key(p), { block: p.block, states: p.states });
      // Unknown must remain untouched; known air must remove this destination stone.
      f.unknown.add("15,64,20");
      f.blocks.set("105,70,200", {
        block: "minecraft:diamond_block",
        states: {},
      });
      f.blocks.set("105,71,200", { block: "minecraft:stone", states: {} });
      const scanned = await f.schematic.execute({
        action: "capture",
        bounds: { min: { x: 10, y: 64, z: 20 }, max: { x: 15, y: 65, z: 20 } },
      });
      const data = (
        scanned.data as { result: Parameters<SchematicTool["execute"]>[0] }
      ).result;
      expect(
        data.palette!.filter((b) => b === "minecraft:oak_stairs")
      ).toHaveLength(2);
      const input = { ...data, origin: { x: 100, y: 70, z: 200 } };
      if (form === "voxels") delete input.regions;
      else {
        delete input.voxels;
        delete input.palette;
        delete input.paletteStates;
      }
      expect((await f.schematic.execute(input)).success).toBe(true);
      expect(f.batches).toHaveLength(1);
      for (const p of source)
        expect(
          f.blocks.get(key({ x: p.x + 90, y: p.y + 6, z: p.z + 180 }))
        ).toEqual({ block: p.block, states: p.states });
      expect(f.blocks.get("105,70,200")?.block).toBe("minecraft:diamond_block");
      expect(f.blocks.get("105,71,200")?.block).toBe("minecraft:air");
    });
  }

  test("legacy string palettes still skip air; explicit place clears it", async () => {
    const f = fixture();
    f.blocks.set("0,64,0", { block: "minecraft:stone", states: {} });
    const input = {
      origin: { y: 64 },
      palette: ["minecraft:air", "dirt", "skip"],
      size: [3, 1, 1],
      voxels: [
        [1, 0],
        [1, 1],
        [1, 2],
      ],
    };
    expect((await f.schematic.execute(input)).success).toBe(true);
    expect(f.blocks.get("0,64,0")?.block).toBe("minecraft:stone");
    expect(
      (await f.schematic.execute({ ...input, air_mode: "place" })).success
    ).toBe(true);
    expect(f.blocks.get("0,64,0")?.block).toBe("minecraft:air");
    expect(f.blocks.has("2,64,0")).toBe(false);
  });

  test("identical state maps with different key order share one fill", async () => {
    const f = fixture();
    const res = await f.schematic.execute({
      regions: [
        {
          x: 0,
          y: 64,
          z: 0,
          block: "oak_stairs",
          states: { weirdo_direction: 2, upside_down_bit: false },
        },
        {
          x: 1,
          y: 64,
          z: 0,
          block: "oak_stairs",
          states: { upside_down_bit: false, weirdo_direction: 2 },
        },
      ],
    });
    expect(res.data).toMatchObject({ fillOps: 1, requestedTotal: 2 });
    expect(f.writes.every((w) => w.states.weirdo_direction === 2)).toBe(true);
  });

  test("capture is read-only, reports coverage and rejects placement arguments", async () => {
    const f = fixture();
    const bounds = { min: { x: 0, y: 64, z: 0 }, max: { x: 0, y: 64, z: 0 } };
    const captured = await f.schematic.execute({ action: "capture", bounds });
    expect(captured.success).toBe(true);
    expect(captured.data).toMatchObject({
      action: "capture",
      bounds,
      coverage: { complete: true },
      result: {
        origin: bounds.min,
        air_mode: "place",
        palette: ["", "minecraft:air"],
      },
    });
    expect(f.writes).toHaveLength(0);
    expect((await f.schematic.execute({ action: "capture" })).success).toBe(
      false
    );
    expect(
      (await f.schematic.execute({ action: "capture", bounds, origin: {} }))
        .success
    ).toBe(false);
    expect((await f.schematic.execute({ bounds })).success).toBe(false);
    expect(
      (
        await f.schematic.execute({
          action: "capture",
          bounds: { ...bounds, min: { ...bounds.min, y: 320 } },
        })
      ).success
    ).toBe(false);
    expect(f.writes).toHaveLength(0);
    expect(
      f.schematic.nativeInputSchema.safeParse({
        action: "capture",
        bounds,
        dimension: "minecraft:nether",
      }).success
    ).toBe(false);
  });
});

test("nested region transforms match single-cell plans and writes after alias resolution", async () => {
  for (const rotation of [0, 90, 180, 270] as const) {
    const boxes = fixture(true),
      cells = fixture(true);
    const common = {
      transform: { rotation, mirror: "x" as const },
      origin: { x: -10, y: 65, z: 8 },
    };
    const a = await boxes.schematic.execute({
      ...common,
      regions: [
        { x: 0, y: 0, z: 0, x2: 6, y2: 3, z2: 4, block: "oak_log" },
        { x: 5, y: 3, z: 3, x2: 1, y2: 1, z2: 1, block: "stone" },
        {
          x: 0,
          y: 2,
          z: 2,
          x2: 3,
          y2: 3,
          z2: 3,
          block: "oak_log",
          states: { pillar_axis: "y" },
        },
        {
          x: 0,
          y: 2,
          z: 3,
          x2: 0,
          y2: 2,
          z2: 3,
          block: "oak_log",
          states: { pillar_axis: "x" },
        },
      ],
    });
    const voxels = Array.from({ length: 140 }, (_, i) => {
      const x = i % 7,
        y = Math.floor(i / 35),
        z = Math.floor(i / 7) % 5;
      const stone = x >= 1 && x <= 5 && y >= 1 && z >= 1 && z <= 3;
      const overlay = x <= 3 && y >= 2 && z >= 2 && z <= 3;
      return [
        1,
        x === 0 && y === 2 && z === 3 ? 3 : overlay ? 2 : stone ? 1 : 0,
      ];
    });
    const b = await cells.schematic.execute({
      ...common,
      size: [7, 4, 5],
      palette: ["oak_log", "stone", "oak_log", "oak_log"],
      paletteStates: [{}, {}, { pillar_axis: "y" }, { pillar_axis: "x" }],
      voxels,
    });
    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    expect(boxes.blocks).toEqual(cells.blocks);
    // Palette order can differ. Compare the ordered rectangles per permutation.
    for (const block of ["minecraft:stone", "minecraft:oak_log"]) {
      const ops = (f: ReturnType<typeof fixture>) =>
        f.batches.flat().filter((op) => op.blockId === block);
      expect(ops(boxes)).toEqual(ops(cells));
    }
  }
});

test("checkpoint placements resolve overlapping regions before full readback", async () => {
  const f = fixture(true);
  const capture = await f.schematic.execute({
    action: "checkpoint",
    bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 31, y: 64, z: 0 } },
  });
  const checkpoint_id = (capture.data as { checkpoint_id: string })
    .checkpoint_id;
  const result = await f.schematic.execute({
    checkpoint_id,
    regions: [
      { x: 0, x2: 31, y: 64, z: 0, block: "stone" },
      { x: 3, x2: 28, y: 64, z: 0, block: "dirt" },
      { x: 10, x2: 20, y: 64, z: 0, block: "stone" },
    ],
  });
  expect(result.data).toMatchObject({
    checkpointVerified: true,
    placedTotal: 32,
    fillOps: 5,
  });
  expect(f.blocks.get("10,64,0")?.block).toBe("minecraft:stone");
  expect(f.blocks.get("9,64,0")?.block).toBe("minecraft:dirt");
  expect(
    (
      await f.schematic.execute({
        action: "restore",
        checkpoint_id,
        conflict_policy: "abort",
      })
    ).success
  ).toBe(true);
});
test("failed registry lookups never poison the next plan", async () => {
  const f = fixture();
  let calls = 0;
  const original = f.world.blockQueryOp.bind(f.world);
  f.world.blockQueryOp = async (args) =>
    ++calls === 1
      ? { statusCode: -1, statusMessage: "unavailable" }
      : original(args);
  const request = {
    action: "plan" as const,
    transform: { rotation: 90 as const },
    regions: [{ x: 0, y: 64, z: 0, block: "oak_log" }],
  };
  expect((await f.schematic.execute(request)).success).toBe(false);
  expect((await f.schematic.execute(request)).success).toBe(true);
  expect((await f.schematic.execute(request)).success).toBe(true);
  expect(calls).toBe(2);
});

test("capable registries batch up to 64 unique materials and cache only complete validated results", async () => {
  const f = fixture();
  const batches: string[][] = [];
  Object.assign(f.world, { supportsMaterialDefaults: true });
  let fault = "short";
  f.world.blockQueryOp = async (args) => {
    expect(args.op).toBe("defaults");
    const blocks = args.blockTypes!;
    batches.push(blocks);
    const defaults = blocks.map((block) => ({ block, states: {} as States }));
    if (fault === "short") defaults.pop();
    if (fault === "id") defaults[0]!.block = "minecraft:other";
    if (fault === "state") defaults[0]!.states = { bad: NaN };
    return { statusCode: 0, statusMessage: "", data: { defaults } };
  };
  const run = () =>
    f.schematic.execute({
      action: "plan",
      transform: { rotation: 90 },
      regions: Array.from({ length: 66 }, (_, x) => ({
        x,
        y: 64,
        z: 0,
        block: "minecraft:material_" + (x % 65),
      })),
    });
  for (const kind of ["short", "id", "state", "valid", "valid"]) {
    fault = kind;
    const result = await run();
    expect(result.success).toBe(kind === "valid");
  }
  expect(batches.map((batch) => batch.length)).toEqual([
    64, 1, 64, 1, 64, 1, 64, 1,
  ]);
  f.schematic.setWorld(null);
  f.schematic.setWorld(f.world);
  expect((await run()).success).toBe(true);
  expect(batches).toHaveLength(10);
  expect(f.writes).toHaveLength(0);
});
