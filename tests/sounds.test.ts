import { expect, test, describe } from "bun:test";
import type { World, SoundOpArgs } from "../src/types/minecraft.js";
import { SoundsTool } from "../src/tools/core/sounds.js";

function makeTool(): { tool: SoundsTool; calls: SoundOpArgs[] } {
  const calls: SoundOpArgs[] = [];
  const world = {
    soundOp: async (args: SoundOpArgs) => {
      calls.push(args);
      return { statusCode: 0, statusMessage: "", data: { played: true } };
    },
  } as unknown as World;
  const tool = new SoundsTool();
  tool.setSocketBEInstances(world, null);
  return { tool, calls };
}

describe("SoundsTool", () => {
  test("play_player routes to a named player", async () => {
    const { tool, calls } = makeTool();
    const res = await tool.execute({
      op: "play_player",
      player: "Kai",
      sound: "random.levelup",
      volume: 1,
      pitch: 1,
    });
    expect(res.success).toBe(true);
    expect(calls[0]).toEqual({
      op: "play_player",
      sound: "random.levelup",
      playerName: "Kai",
      volume: 1,
      pitch: 1,
    });
  });

  test("play_player requires a player", async () => {
    const { tool, calls } = makeTool();
    const res = await tool.execute({ op: "play_player", sound: "x" });
    expect(res.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("play_world requires a location and forwards it", async () => {
    const { tool, calls } = makeTool();
    const missing = await tool.execute({
      op: "play_world",
      sound: "ambient.cave",
    });
    expect(missing.success).toBe(false);

    const res = await tool.execute({
      op: "play_world",
      sound: "ambient.cave",
      x: 0,
      y: 64,
      z: 0,
    });
    expect(res.success).toBe(true);
    expect(calls[0]).toEqual({
      op: "play_world",
      sound: "ambient.cave",
      location: { x: 0, y: 64, z: 0 },
    });
  });
});
