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
  tool.setSocketBEInstances(world, null);
  return { tool, calls };
}

describe("BlockQueryTool", () => {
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

  test("scan batches locations into 64-block calls", async () => {
    const locations = Array.from({ length: 130 }, (_, i) => ({
      x: i,
      y: 64,
      z: 0,
    }));
    const { tool, calls } = makeTool((args) => ({
      statusCode: 0,
      statusMessage: "",
      data: {
        blocks: (args.locations ?? []).map((l) => ({
          ...l,
          block: "minecraft:stone",
          states: {},
        })),
      },
    }));
    const res = await tool.execute({ op: "scan", locations });
    expect(res.success).toBe(true);
    // 130 → 64 + 64 + 2
    expect(calls).toHaveLength(3);
    expect(calls[0]?.locations).toHaveLength(64);
    expect(calls[2]?.locations).toHaveLength(2);
    expect((res.data as Record<string, unknown>)["blocks"]).toHaveLength(130);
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
