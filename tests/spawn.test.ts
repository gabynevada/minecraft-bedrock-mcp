import { expect, test, describe } from "bun:test";
import type { World } from "../src/types/minecraft.js";
import { SpawnTool } from "../src/tools/core/spawn.js";
import type { ToolCallResult } from "../src/types.js";

function makeFakeWorld(): { world: World; calls: string[] } {
  const calls: string[] = [];
  const world = {
    runCommand: async (command: string) => {
      calls.push(command);
      return { statusCode: 0, statusMessage: "ok" };
    },
  } as unknown as World;
  return { world, calls };
}

function makeTool(executor: (command: string) => Promise<ToolCallResult>): {
  tool: SpawnTool;
  worldCalls: string[];
  execCalls: string[];
} {
  const tool = new SpawnTool();
  const { world, calls: worldCalls } = makeFakeWorld();
  const execCalls: string[] = [];
  tool.setSocketBEInstances(world, null);
  tool.setCommandExecutor((command) => {
    execCalls.push(command);
    return executor(command);
  });
  return { tool, worldCalls, execCalls };
}

describe("SpawnTool chunk-loading", () => {
  test("wraps the summon batch in a ticking area covering the footprint", async () => {
    const { tool, worldCalls, execCalls } = makeTool(async () => ({
      success: true,
      message: "ok",
    }));

    const res = await tool.execute({
      entity: "zombie",
      count: 6,
      x: 100,
      y: 64,
      z: 200,
      radius: 8,
      pattern: "ring",
    });

    expect(res.success).toBe(true);
    // Every summon ran through the command executor.
    expect(execCalls.filter((c) => c.startsWith("summon zombie")).length).toBe(
      6
    );
    // The footprint was kept loaded and then released.
    const add = worldCalls.find((c) => c.startsWith("tickingarea add"));
    const remove = worldCalls.find((c) => c.startsWith("tickingarea remove"));
    expect(add).toBeDefined();
    expect(remove).toBeDefined();
    // Ring of radius 8 around (100,64,200) stays within [92,108] on x/z.
    const m = add!.match(
      /tickingarea add (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+)/
    );
    expect(m).not.toBeNull();
    const n = (g: number) => Number(m![g]);
    expect(n(1)).toBeGreaterThanOrEqual(91); // minX
    expect(n(4)).toBeLessThanOrEqual(109); // maxX
    expect(n(3)).toBeGreaterThanOrEqual(191); // minZ
    expect(n(6)).toBeLessThanOrEqual(209); // maxZ
    expect(n(2)).toBe(64); // minY
    expect(n(5)).toBe(64); // maxY
  });

  test("still spawns (best-effort) when no world is available", async () => {
    const tool = new SpawnTool();
    const execCalls: string[] = [];
    tool.setCommandExecutor(async (command) => {
      execCalls.push(command);
      return { success: true, message: "ok" };
    });

    const res = await tool.execute({
      entity: "creeper",
      count: 3,
      x: 0,
      y: 70,
      z: 0,
    });

    expect(res.success).toBe(true);
    expect(execCalls.length).toBe(3);
  });
});
