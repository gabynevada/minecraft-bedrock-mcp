import { expect, test, describe } from "bun:test";
import type { World, EffectOpArgs } from "../src/types/minecraft.js";
import { EffectsTool } from "../src/tools/core/effects.js";

function makeTool(result: {
  statusCode: number;
  statusMessage: string;
  data?: unknown;
}): { tool: EffectsTool; calls: EffectOpArgs[] } {
  const calls: EffectOpArgs[] = [];
  const world = {
    effectOp: async (args: EffectOpArgs) => {
      calls.push(args);
      return result;
    },
  } as unknown as World;
  const tool = new EffectsTool();
  tool.setSocketBEInstances(world, null);
  return { tool, calls };
}

describe("EffectsTool", () => {
  test("add sends seconds duration and amplifier", async () => {
    const { tool, calls } = makeTool({
      statusCode: 0,
      statusMessage: "",
      data: { applied: true },
    });
    const res = await tool.execute({
      op: "add",
      player: "Kai",
      effect: "speed",
      duration: 30,
      amplifier: 1,
    });
    expect(res.success).toBe(true);
    expect(calls[0]).toEqual({
      op: "add",
      playerName: "Kai",
      effect: "speed",
      duration: 30,
      amplifier: 1,
    });
  });

  test("list maps effects array into the result", async () => {
    const { tool } = makeTool({
      statusCode: 0,
      statusMessage: "",
      data: {
        effects: [{ type: "minecraft:speed", duration: 200, amplifier: 1 }],
      },
    });
    const res = await tool.execute({ op: "list", player: "gabynevada" });
    expect(res.success).toBe(true);
    expect((res.data as Record<string, unknown>)["effects"]).toHaveLength(1);
  });

  test("rejects an unknown effect name without a round-trip", async () => {
    const { tool, calls } = makeTool({ statusCode: 0, statusMessage: "" });
    const res = await tool.execute({
      op: "add",
      player: "Kai",
      effect: "super_speed",
    });
    expect(res.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("strips a minecraft: prefix before validating/sending", async () => {
    const { tool, calls } = makeTool({
      statusCode: 0,
      statusMessage: "",
      data: { applied: true },
    });
    const res = await tool.execute({
      op: "add",
      player: "Kai",
      effect: "minecraft:regeneration",
    });
    expect(res.success).toBe(true);
    expect(calls[0]?.effect).toBe("regeneration");
  });

  test("clear reports the cleared count", async () => {
    const { tool } = makeTool({
      statusCode: 0,
      statusMessage: "",
      data: { cleared: 3 },
    });
    const res = await tool.execute({ op: "clear", player: "Kai" });
    expect(res.message).toContain("3");
  });

  test("propagates a pack-side failure", async () => {
    const { tool } = makeTool({
      statusCode: -1,
      statusMessage: "Player Kai not found",
    });
    const res = await tool.execute({ op: "clear", player: "Kai" });
    expect(res.success).toBe(false);
    expect(res.message).toContain("not found");
  });
});
