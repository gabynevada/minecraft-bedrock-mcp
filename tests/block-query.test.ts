import { expect, test, describe } from "bun:test";
import type {
  World,
  BlockQueryOpArgs,
  Vector3,
} from "../src/types/minecraft.js";
import { BlockQueryTool } from "../src/tools/core/block-query.js";

function makeTool(
  handler: (args: BlockQueryOpArgs) => {
    statusCode: number;
    statusMessage: string;
    data?: unknown;
  }
): { tool: BlockQueryTool; calls: BlockQueryOpArgs[] } {
  const calls: BlockQueryOpArgs[] = [];
  const world = {
    blockQueryOp: async (args: BlockQueryOpArgs) => {
      calls.push(args);
      return handler(args);
    },
  } as unknown as World;
  const tool = new BlockQueryTool();
  tool.setWorld(world);
  return { tool, calls };
}

describe("BlockQueryTool", () => {
  test("unloaded block reads are unknown, including older pack air placeholders", async () => {
    for (const block of [null, "minecraft:air"]) {
      const { tool } = makeTool(() => ({
        statusCode: 0,
        statusMessage: "",
        data: { block, states: {}, unloaded: true, loaded: false },
      }));
      const res = await tool.execute({
        op: "get",
        x: 100000,
        y: -61,
        z: 100000,
      });
      expect(res.success).toBe(false);
      expect(res.message).toContain("unknown (chunk unloaded)");
      expect(res.message).not.toContain("minecraft:air");
      expect(res.data).toMatchObject({ block: null, loaded: false });
    }
  });

  test("loaded air is a successful known read", async () => {
    const { tool } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
      data: { block: "minecraft:air", states: {}, loaded: true },
    }));
    const res = await tool.execute({ op: "get", x: 0, y: 64, z: 0 });
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ block: "minecraft:air", loaded: true });
  });

  test("find normalizes IDs and reports an incomplete search", async () => {
    const { tool, calls } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
      data: { matches: [], count: 0, unknown: 2, complete: false },
    }));
    const res = await tool.execute({
      op: "find",
      from: { x: 0, y: 0, z: 0 },
      to: { x: 1, y: 0, z: 0 },
      blockType: "glass_pane",
    });
    expect(calls[0]?.blockType).toBe("minecraft:glass_pane");
    expect(res.success).toBe(false);
    expect(res.message).toContain("incomplete search");
    expect(res.data).toMatchObject({ unknown: 2, complete: false });
  });
  test("get returns block type and states", async () => {
    const { tool, calls } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
      data: {
        block: "minecraft:oak_stairs",
        states: { weirdo_direction: 2, upside_down_bit: false },
        location: { x: 100, y: 64, z: 200 },
      },
    }));
    const res = await tool.execute({ op: "get", x: 100, y: 64, z: 200 });
    expect(res.success).toBe(true);
    expect(calls[0]).toEqual({ op: "get", x: 100, y: 64, z: 200 });
    const data = res.data as Record<string, unknown>;
    expect(data["block"]).toBe("minecraft:oak_stairs");
    expect(
      (data["states"] as Record<string, unknown>)["weirdo_direction"]
    ).toBe(2);
  });

  test("scan is not a public op (exact area readback uses read)", async () => {
    const { tool, calls } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
    }));
    const res = await tool.execute({ op: "scan" });
    expect(res.success).toBe(false);
    expect(res.message).toContain("Unknown op");
    expect(calls).toHaveLength(0);
  });

  test("find rejects an over-large bounding box before any round-trip", async () => {
    const { tool, calls } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
    }));
    const res = await tool.execute({
      op: "find",
      from: { x: 0, y: 0, z: 0 },
      to: { x: 50, y: 50, z: 50 },
      blockType: "minecraft:chest",
    });
    expect(res.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("find returns matched coordinates", async () => {
    const { tool } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
      data: { matches: [{ x: 1, y: 2, z: 3 }], count: 1 },
    }));
    const res = await tool.execute({
      op: "find",
      from: { x: 0, y: 0, z: 0 },
      to: { x: 5, y: 5, z: 5 },
      blockType: "minecraft:chest",
    });
    expect(res.success).toBe(true);
    expect(res.message).toContain("1");
  });

  test("read returns grouped states, known air and optional filter without changing coverage", async () => {
    const { tool, calls } = makeTool((args) => ({
      statusCode: 0,
      statusMessage: "",
      data: {
        blocks: args.locations!.map((p) => ({
          ...p,
          loaded: true,
          block:
            p.x === 0
              ? "minecraft:oak_stairs"
              : p.x === 1
                ? "minecraft:air"
                : "minecraft:dirt",
          states: p.x === 0 ? { weirdo_direction: 1 } : {},
        })),
      },
    }));
    const args = {
      op: "read",
      bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 2, y: 64, z: 0 } },
    };
    const result = await tool.execute(args);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      coverage: { complete: true, observed: 3 },
      result: {
        air_mode: "place",
        palette: [
          "",
          "minecraft:oak_stairs",
          "minecraft:air",
          "minecraft:dirt",
        ],
        stats: { cells: 3, matched: 2, air: 1, unknown: 0 },
      },
    });
    const filtered = await tool.execute({ ...args, palette: ["oak_stairs"] });
    expect(filtered.data).toMatchObject({
      coverage: { complete: true, observed: 3 },
      result: {
        palette: ["", "minecraft:oak_stairs"],
        stats: { matched: 1, air: 1, filtered: 1 },
      },
    });
    expect(calls.every((call) => call.op === "scan")).toBe(true);
  });

  test("RLE format omits coordinate echoes and keeps authoritative stateful runs", async () => {
    const { tool } = makeTool((args) => ({
      statusCode: 0,
      statusMessage: "",
      data: {
        blocks: args.locations!.map((p) => ({
          ...p,
          loaded: true,
          block: "minecraft:oak_log",
          states: { pillar_axis: "x" },
        })),
      },
    }));
    const args = {
      op: "read",
      bounds: { min: { x: 80, y: -60, z: 80 }, max: { x: 95, y: -45, z: 95 } },
    };
    const compact = await tool.execute({ ...args, format: "rle" });
    const full = await tool.execute(args);
    expect(compact.success).toBe(true);
    const read = (data: unknown) =>
      (data as { result: Record<string, unknown> }).result;
    const { regions, cells, ...fields } = read(full.data);
    expect(regions).toBeDefined();
    expect(cells).toBeDefined();
    expect(read(compact.data)).toEqual({
      ...fields,
      regionsTruncated: true,
      cellsTruncated: true,
    });
    expect(read(compact.data).voxels).toEqual([[4096, 1]]);
    expect(JSON.stringify(compact.data).length).toBeLessThan(1000);
    expect(JSON.stringify(full.data).length).toBeGreaterThan(32768);
  });

  test("read rejects partial, fractional, unsupported or mixed inputs before acquisition", async () => {
    const { tool, calls } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
    }));
    const bounds = { min: { x: 0, y: 64, z: 0 }, max: { x: 0, y: 64, z: 0 } };
    for (const args of [
      { op: "read" },
      { op: "read", bounds: { ...bounds, max: { ...bounds.max, x: 0.5 } } },
      { op: "read", bounds, x: 0 },
      { op: "read", bounds, palette: ["bad id"] },
      { op: "read", bounds, dimension: "minecraft:nether" },
    ])
      expect((await tool.execute(args)).success).toBe(false);
    expect(calls).toHaveLength(0);
    expect(
      tool.nativeInputSchema.safeParse({ op: "read", bounds }).success
    ).toBe(true);
  });
});

test("get_many returns input order, repeats, air and explicit unknowns in one scan", async () => {
  const [a, b, c, d] = [0, 1, 2, 3].map((x) => ({ x, y: 64, z: -1 })) as [
    Vector3,
    Vector3,
    Vector3,
    Vector3,
  ];
  const { tool, calls } = makeTool(() => ({
    statusCode: 0,
    statusMessage: "",
    data: {
      blocks: [
        { ...b, block: "minecraft:air", loaded: true },
        { ...a, block: "minecraft:oak_log", states: { pillar_axis: "x" } },
        { ...c, block: "minecraft:stone", states: {} },
        { ...c, block: "minecraft:dirt", states: {} },
        { ...d, block: "minecraft:air", loaded: false },
      ],
    },
  }));
  const result = await tool.execute({
    op: "get_many",
    locations: [a, b, a, c, d],
  });
  expect(calls).toEqual([{ op: "scan", locations: [a, b, c, d] }]);
  const log = {
    ...a,
    loaded: true,
    block: "minecraft:oak_log",
    states: { pillar_axis: "x" },
  };
  expect(result.success).toBe(false);
  expect(result.data).toEqual({
    op: "get_many",
    blocks: [
      log,
      { ...b, loaded: true, block: "minecraft:air", states: {} },
      log,
      { ...c, loaded: false, block: null, states: {} },
      { ...d, loaded: false, block: null, states: {} },
    ],
    coverage: { requested: 5, observed: 3, unknown: 2, complete: false },
  });
});
test("get_many validates every position before dispatch and permits 512", async () => {
  const { tool, calls } = makeTool(({ locations }) => ({
    statusCode: 0,
    statusMessage: "",
    data: {
      blocks: locations!.map((p) => ({
        ...p,
        block: "minecraft:stone",
        states: {},
      })),
    },
  }));
  const valid = { x: 0, y: 0, z: 0 };
  for (const locations of [
    [],
    [valid, { ...valid, z: 0.5 }],
    [{ ...valid, y: 320 }],
    Array(513).fill(valid),
  ]) {
    expect((await tool.execute({ op: "get_many", locations })).success).toBe(
      false
    );
  }
  expect(calls).toHaveLength(0);
  expect(
    (
      await tool.execute({
        op: "get_many",
        locations: Array.from({ length: 512 }, (_, x) => ({ ...valid, x })),
      })
    ).success
  ).toBe(true);
  expect(calls[0]?.locations).toHaveLength(512);
});
