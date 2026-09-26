import { expect, test, describe } from "bun:test";
import type { World, EntityOpArgs } from "../src/types/minecraft.js";
import { EntitiesTool } from "../src/tools/core/entities.js";

function makeTool(result: {
  statusCode: number;
  statusMessage: string;
  data?: unknown;
}): { tool: EntitiesTool; calls: EntityOpArgs[] } {
  const calls: EntityOpArgs[] = [];
  const world = {
    entityOp: async (args: EntityOpArgs) => {
      calls.push(args);
      return result;
    },
  } as unknown as World;
  const tool = new EntitiesTool();
  tool.setSocketBEInstances(world);
  return { tool, calls };
}

describe("EntitiesTool", () => {
  test("rejects a partial search origin instead of silently defaulting", async () => {
    const { tool, calls } = makeTool({ statusCode: 0, statusMessage: "" });
    const res = await tool.execute({ op: "query", x: 100, maxDistance: 5 });
    expect(res.success).toBe(false);
    expect(res.message).toContain("all of x, y, z");
    expect(calls).toHaveLength(0);
  });
  test("requires at least one filter", async () => {
    const { tool, calls } = makeTool({ statusCode: 0, statusMessage: "" });
    const res = await tool.execute({ op: "count" });
    expect(res.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("maps location + maxDistance + type into the task", async () => {
    const { tool, calls } = makeTool({
      statusCode: 0,
      statusMessage: "",
      data: { count: 4 },
    });
    const res = await tool.execute({
      op: "count",
      entityType: "minecraft:zombie",
      x: 100,
      y: 64,
      z: 200,
      maxDistance: 32,
    });
    expect(res.success).toBe(true);
    expect(calls[0]).toEqual({
      op: "count",
      entityType: "minecraft:zombie",
      location: { x: 100, y: 64, z: 200 },
      maxDistance: 32,
    });
  });

  test("query returns entity list and truncation flag", async () => {
    const { tool } = makeTool({
      statusCode: 0,
      statusMessage: "",
      data: {
        entities: [
          {
            id: "1",
            typeId: "minecraft:zombie",
            location: { x: 0, y: 0, z: 0 },
            nameTag: "",
          },
        ],
        count: 70,
        truncated: true,
      },
    });
    const res = await tool.execute({
      op: "query",
      entityType: "minecraft:zombie",
    });
    expect(res.success).toBe(true);
    expect(res.message).toContain("64");
  });

  test("tag_add requires tagName", async () => {
    const { tool, calls } = makeTool({ statusCode: 0, statusMessage: "" });
    const res = await tool.execute({
      op: "tag_add",
      entityType: "minecraft:zombie",
    });
    expect(res.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("remove reports the despawn count", async () => {
    const { tool } = makeTool({
      statusCode: 0,
      statusMessage: "",
      data: { removed: 12 },
    });
    const res = await tool.execute({
      op: "remove",
      entityType: "minecraft:zombie",
      maxDistance: 48,
    });
    expect(res.message).toContain("12");
  });
});
