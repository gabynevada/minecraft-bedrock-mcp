import { expect, test, describe } from "bun:test";
import type { World } from "../src/types/minecraft.js";
import { PackTaskError } from "../src/transport/pack-errors.js";
import { SpawnTool } from "../src/tools/core/spawn.js";
import { BlocksTool } from "../src/tools/core/blocks.js";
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
  tool.setWorld(world);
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

describe("a connection that is lost around a change of the world", () => {
  /** Loses the connection when the area is added, or during the change. */
  function losing(when: "before" | "during") {
    const connection = new AbortController();
    const lose = () => connection.abort(new Error("World connection changed"));
    let changes = 0;
    const change = () => {
      changes++;
      if (when === "during") lose();
    };
    const world = {
      connectionSignal: connection.signal,
      runCommand: async () => {
        if (when === "before") lose();
        return { statusCode: 0, statusMessage: "" };
      },
      setBlock: async () => change(),
      fillBlocks: async () => {
        change();
        return 8;
      },
    } as unknown as World;
    return { world, change, changes: () => changes };
  }
  const wave = { entity: "pig", count: 4, x: 10, y: 64, z: -20 };
  const block = { action: "set_block", x: 1, y: 70, z: 2, block_id: "stone" };
  const area = { ...block, action: "fill_area", x2: 2, y2: 71, z2: 3 };

  test("a spawn keeps the outcome of its commands", async () => {
    const { world, change } = losing("during");
    const tool = new SpawnTool();
    tool.setWorld(world);
    tool.setBatchExecutor(async () => {
      change();
      return { success: false, outcome: "unknown", retryable: false };
    });
    expect(await tool.execute(wave)).toMatchObject({
      success: false,
      outcome: "unknown",
      data: { entity: "pig", requested: 4 },
    });
  });

  test("a placement that never left the bridge says so", async () => {
    const { world, change } = losing("during");
    world.setBlock = async () => {
      change();
      throw new PackTaskError(
        "Pack disconnected",
        "not_started",
        "PACK_DISCONNECTED"
      );
    };
    const tool = new BlocksTool();
    tool.setWorld(world);
    expect(await tool.execute(block)).toMatchObject({
      success: false,
      outcome: "not_started",
      code: "PACK_DISCONNECTED",
    });
  });

  test("a placement that was confirmed stays a success", async () => {
    for (const args of [block, area]) {
      const { world, changes } = losing("during");
      const tool = new BlocksTool();
      tool.setWorld(world);
      expect((await tool.execute(args)).success).toBe(true);
      expect(changes()).toBe(1);
    }
  });

  test("work that never began says so", async () => {
    const notStarted = {
      success: false,
      outcome: "not_started",
      code: "WORLD_CHANGED",
      retryable: false,
    };
    const lost = losing("before");
    const spawn = new SpawnTool();
    spawn.setWorld(lost.world);
    spawn.setBatchExecutor(async () => {
      lost.change();
      return { success: true };
    });
    expect(await spawn.execute(wave)).toMatchObject(notStarted);
    expect(lost.changes()).toBe(0);
    for (const args of [block, area]) {
      const { world, changes } = losing("before");
      const tool = new BlocksTool();
      tool.setWorld(world);
      expect(await tool.execute(args)).toMatchObject(notStarted);
      expect(changes()).toBe(0);
    }
  });
});

test("a spawn whose job was refused names the reason", async () => {
  const { tool } = makeTool(async () => ({ success: true }));
  tool.setBatchExecutor(async () => ({
    success: false,
    message: "JOB_CAPACITY",
    outcome: "not_started",
    retryable: true,
  }));
  expect(
    await tool.execute({ entity: "pig", count: 4, x: 0, y: 64, z: 0 })
  ).toMatchObject({
    success: false,
    message: "JOB_CAPACITY",
    outcome: "not_started",
    retryable: true,
    data: { spawned: 0 },
  });
});
