import { expect, test, describe } from "bun:test";
import type { World, BlockQueryOpArgs } from "../src/types/minecraft.js";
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
  tool.setSocketBEInstances(world);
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

  test("scan is no longer an op (area readback lives in the scan tool)", async () => {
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
});
