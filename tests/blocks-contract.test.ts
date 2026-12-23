import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BlocksTool } from "../src/tools/core/blocks.js";
import { PackBridge, PackTaskError } from "../src/transport/pack-bridge.js";
import { startHarness, type Harness } from "./helpers/harness.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h?.stop();
});
const set = (x: number, block_id: string, mode = "replace", extra = {}) =>
  h.client.callTool("blocks", {
    action: "set_block",
    x,
    y: 80,
    z: 0,
    block_id,
    mode,
    ...extra,
  });
const fill = (mode: string, extra = {}) =>
  h.client.callTool("blocks", {
    action: "fill_area",
    x: 102,
    y: 82,
    z: 2,
    x2: 100,
    y2: 80,
    z2: 0,
    block_id: "glass",
    mode,
    ...extra,
  });

describe("blocks canonical contract over MCP", () => {
  test("keep preserves occupied cells and fills only air", async () => {
    expect((await set(91, "gold_block")).isError).toBe(false);
    expect((await set(91, "dirt", "keep")).isError).toBe(false);
    expect(h.world.getBlockDirect(91, 80, 0).block).toBe(
      "minecraft:gold_block"
    );
    expect((await set(92, "stone", "keep")).isError).toBe(false);
    expect(h.world.getBlockDirect(92, 80, 0).block).toBe("minecraft:stone");
    expect(
      (
        await h.client.callTool("blocks", {
          action: "fill_area",
          x: 91,
          y: 80,
          z: 0,
          x2: 93,
          y2: 80,
          z2: 0,
          block_id: "dirt",
          mode: "keep",
        })
      ).isError
    ).toBe(false);
    expect(h.world.getBlockDirect(91, 80, 0).block).toBe(
      "minecraft:gold_block"
    );
    expect(h.world.getBlockDirect(92, 80, 0).block).toBe("minecraft:stone");
    expect(h.world.getBlockDirect(93, 80, 0).block).toBe("minecraft:dirt");
  });
  test("reversed corners, outline and hollow preserve their different interiors", async () => {
    await fill("replace", { block_id: "stone" });
    expect((await fill("outline")).isError).toBe(false);
    expect(h.world.getBlockDirect(101, 81, 1).block).toBe("minecraft:stone");
    expect(h.world.getBlockDirect(102, 82, 2).block).toBe("minecraft:glass");
    expect((await fill("hollow", { block_id: "gold_block" })).isError).toBe(
      false
    );
    expect(h.world.getBlockDirect(101, 81, 1).block).toBe("minecraft:air");
    expect(h.world.getBlockDirect(100, 80, 0).block).toBe(
      "minecraft:gold_block"
    );
    const writes = h.pack.tasksSeen.filter(
      (t) => t.type === "blockWriteOp" && t.op === "fill"
    );
    expect(writes[writes.length - 1]).toMatchObject({
      from: { x: 100, y: 80, z: 0 },
      to: { x: 102, y: 82, z: 2 },
      mode: "hollow",
    });
  });
  test("states preserve primitive types and destroy is forwarded to the pack", async () => {
    const states = { weirdo_direction: 2, upside_down_bit: true };
    expect((await set(94, "oak_stairs", "destroy", { states })).isError).toBe(
      false
    );
    expect(h.world.getBlockDirect(94, 80, 0).states).toEqual(states);
    expect(
      h.pack.tasksSeen.filter((t) => t.type === "blockWriteOp").slice(-1)[0]
    ).toMatchObject({ mode: "destroy", blockStates: states });
    expect(
      (await set(95, "oak_log", "replace", { states: { pillar_axis: "x" } }))
        .isError
    ).toBe(false);
    expect(h.world.getBlockDirect(95, 80, 0).states).toEqual({
      pillar_axis: "x",
    });
  });
  test("top-block queries preserve an explicit zero ceiling", async () => {
    h.world.setBlockDirect(99, -1, 0, "minecraft:stone");
    h.world.setBlockDirect(99, 5, 0, "minecraft:stone");
    expect(
      (
        await h.client.callTool("blocks", {
          action: "get_top_solid_block",
          x: 99,
          y: 0,
          z: 0,
        })
      ).isError
    ).toBe(false);
    expect(
      h.pack.tasksSeen.filter((task) => task.type === "dimQuery").slice(-1)[0]
    ).toMatchObject({ yMax: 0 });
  });
  test("invalid and oversized operations never reach mutation", async () => {
    const before = h.pack.tasksSeen.length;
    for (const args of [
      {
        action: "set_block",
        x: 1,
        y: 80,
        z: 0,
        block_id: "stone",
        mode: "hollow",
      },
      { action: "set_block", x: 1.2, y: 80, z: 0, block_id: "stone" },
      { action: "set_block", x: 1, y: 320, z: 0, block_id: "stone" },
      { action: "set_block", x: 1, y: 80, z: 0, block_id: 'stone["foo"=1]' },
      {
        action: "set_block",
        x: 1,
        y: 80,
        z: 0,
        block_id: "stone",
        states: { bad: [] },
      },
      {
        action: "fill_area",
        x: 32,
        y: 31,
        z: 31,
        x2: 0,
        y2: 0,
        z2: 0,
        block_id: "stone",
      },
      { action: "get_top_solid_block", x: 1 },
      { action: "set_block", block_id: "stone" },
      {
        action: "sequence",
        steps: [
          { type: "set_block", x: 96, y: 80, z: 0, block_id: "gold_block" },
          {
            type: "fill_area",
            x: 32,
            y: 31,
            z: 31,
            x2: 0,
            y2: 0,
            z2: 0,
            block_id: "stone",
          },
        ],
      },
    ])
      expect((await h.client.callTool("blocks", args)).isError).toBe(true);
    expect(h.pack.tasksSeen.length).toBe(before);
  });
  test("discovery and direct calls use identical strict action validation", async () => {
    const tool = new BlocksTool();
    expect(
      tool.nativeInputSchema.safeParse({ action: "set_block" }).success
    ).toBe(false);
    expect(
      tool.nativeInputSchema.safeParse({
        action: "set_block",
        x: 1,
        y: 80,
        z: 1,
        block_id: "stone",
        unknown: true,
      }).success
    ).toBe(false);
    expect((await tool.execute({ action: "set_block" })).success).toBe(false);
  });
});

test("adapter propagates native failure instead of reporting successful writes", async () => {
  const bridge = new PackBridge(0);
  bridge.enqueueTask = async (task) => ({
    id: task.id,
    statusCode: -1,
    statusMessage: "Invalid block state",
  });
  await expect(
    bridge.world.setBlock({ x: 0, y: 0, z: 0 }, "stone")
  ).rejects.toThrow("Invalid block state");
  await expect(bridge.world.getTopSolidBlock()).rejects.toThrow(
    "Invalid block state"
  );
  await expect(
    bridge.world.fillBlocks({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, "stone")
  ).rejects.toThrow("Invalid block state");
});

test("legacy pack rejects nonreplace before dispatch", async () => {
  const bridge = new PackBridge(0);
  let dispatched = false;
  bridge.enqueueTask = async (task) => {
    dispatched = true;
    return { id: task.id, statusCode: 0, statusMessage: "ok" };
  };
  await expect(
    bridge.world.setBlock({ x: 0, y: 0, z: 0 }, "stone", { mode: "keep" })
  ).rejects.toBeInstanceOf(PackTaskError);
  expect(dispatched).toBe(false);
});
