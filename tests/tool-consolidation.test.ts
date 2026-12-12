import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startHarness, type Harness } from "./helpers/harness.js";
import { makePlayer } from "./helpers/fake-world.js";
import { shapeCases } from "./helpers/shape-cases.js";
import { runSequence } from "../src/utils/sequence-runner.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ world: { players: [makePlayer("Gaby")] } });
});
afterAll(async () => {
  await h?.stop();
});

describe("consolidated tools", () => {
  test("removed aliases are unavailable, including world.run_command", async () => {
    const names = await h.client.listTools();
    expect(names).toHaveLength(22);
    for (const name of [
      "send_message",
      "spawn",
      ...shapeCases().map((c) => `build_${c.shape}`),
    ]) {
      expect(names).not.toContain(name);
      expect((await h.client.callTool(name, {})).isError).toBe(true);
    }
    expect(
      (
        await h.client.callTool("world", {
          action: "run_command",
          command: "say unwanted",
        })
      ).isError
    ).toBe(true);
    expect(h.world.commandLog.some((c) => c.includes("unwanted"))).toBe(false);
  });
  for (const { shape, params, centerX } of shapeCases()) {
    test(`${shape} describes parameters and places blocks`, async () => {
      const description = await h.client.callTool("build_shape", {
        shape,
        action: "describe",
      });
      expect(description.isError).toBe(false);
      expect(description.text).toContain("required");
      const result = await h.client.callTool("build_shape", { shape, params });
      expect(result.isError).toBe(false);
      const found = await h.client.callTool("block_query", {
        op: "find",
        from: { x: centerX - 5, y: -61, z: 35 },
        to: { x: centerX + 5, y: -48, z: 45 },
        blockType: "gold_block",
      });
      expect(found.isError).toBe(false);
      const structured = found.raw.result?.["structuredContent"] as {
        data: { count: number };
      };
      expect(structured.data.count).toBeGreaterThan(0);
      expect(result.raw.result?.["structuredContent"]).toMatchObject({
        data: {
          requestedBlocks: structured.data.count,
          blocksPlaced: structured.data.count,
          fullyPlaced: true,
        },
      });
    }, 15000);
  }
  test("shape-specific validation rejects missing and invalid parameters", async () => {
    for (const params of [
      { centerX: 0 },
      { centerX: 0, centerY: 64, centerZ: 0, radius: -2 },
      { centerX: 0, centerY: 64, centerZ: 0, radius: 2, typo: 5 },
    ]) {
      expect(
        (await h.client.callTool("build_shape", { shape: "sphere", params }))
          .isError
      ).toBe(true);
    }
  });
  test("entities.spawn creates a queryable wave and validates required fields", async () => {
    expect(
      (
        await h.client.callTool("entities", {
          op: "spawn",
          entityType: "cow",
          count: 3,
          x: 10,
          y: 64,
          z: 10,
        })
      ).isError
    ).toBe(false);
    const count = await h.client.callTool("entities", {
      op: "count",
      entityType: "minecraft:cow",
    });
    expect(count.raw.result?.["structuredContent"]).toMatchObject({
      data: { count: 3 },
    });
    expect(
      (
        await h.client.callTool("entities", {
          op: "spawn",
          entityType: "cow",
          count: 2,
        })
      ).isError
    ).toBe(true);
  });
  test("sequence retains scan images and structured readback across action/op tools", async () => {
    const r = await h.client.callTool("sequence", {
      steps: [
        {
          tool: "execute_command",
          type: "execute",
          command: "setblock 5 65 5 gold_block",
        },
        { tool: "block_query", type: "get", x: 5, y: 65, z: 5 },
        {
          tool: "scan",
          type: "inspect",
          bounds: { min: { x: 5, y: 65, z: 5 }, max: { x: 5, y: 65, z: 5 } },
        },
      ],
    });
    expect(r.isError).toBe(false);
    expect(r.images).toHaveLength(1);
    expect(r.raw.result?.["structuredContent"]).toMatchObject({
      data: {
        results: [
          { success: true },
          { success: true, data: { block: "minecraft:gold_block" } },
          { success: true, imageStart: 0, imageCount: 1 },
        ],
      },
    });
  });
  test("sequence preserves observations on failure and reports continue failures", async () => {
    for (const on_error of ["stop", "continue"]) {
      const r = await h.client.callTool("sequence", {
        steps: [
          {
            tool: "scan",
            type: "inspect",
            bounds: { min: { x: 5, y: 65, z: 5 }, max: { x: 5, y: 65, z: 5 } },
          },
          { tool: "execute_command", type: "execute", command: "", on_error },
          { tool: "world", type: "get_players" },
        ],
      });
      expect(r.isError).toBe(true);
      expect(r.images).toHaveLength(1);
      expect(r.raw.result?.["structuredContent"]).toMatchObject({
        data: { failed: 1, skipped: on_error === "stop" ? 1 : 0 },
      });
    }
  });
  test("sequence keeps default schematic placement and explicit place/capture dispatch", async () => {
    const bounds = {
      min: { x: 1600, y: 70, z: 1600 },
      max: { x: 1601, y: 70, z: 1600 },
    };
    const result = await h.client.callTool("sequence", {
      steps: [
        {
          tool: "schematic",
          type: "execute",
          regions: [{ x: 1600, y: 70, z: 1600, block: "gold_block" }],
        },
        {
          tool: "schematic",
          type: "place",
          regions: [{ x: 1601, y: 70, z: 1600, block: "diamond_block" }],
        },
        { tool: "schematic", type: "capture", bounds },
      ],
    });
    expect(result.isError).toBe(false);
    expect(h.world.getBlockDirect(1600, 70, 1600).block).toBe(
      "minecraft:gold_block"
    );
    expect(h.world.getBlockDirect(1601, 70, 1600).block).toBe(
      "minecraft:diamond_block"
    );
    expect(result.raw.result?.["structuredContent"]).toMatchObject({
      data: {
        results: [
          { success: true },
          { success: true },
          {
            success: true,
            data: { action: "capture", result: { size: [2, 1, 1] } },
          },
        ],
      },
    });
  });
  test("sequence still rejects execute for scan's required action before writes", async () => {
    const result = await h.client.callTool("sequence", {
      steps: [
        {
          tool: "execute_command",
          type: "execute",
          command: "setblock 1700 70 1700 diamond_block",
        },
        {
          tool: "scan",
          type: "execute",
          bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 0, y: 64, z: 0 } },
        },
      ],
    });
    expect(result.isError).toBe(true);
    expect(h.world.getBlockDirect(1700, 70, 1700).block).not.toBe(
      "minecraft:diamond_block"
    );
  });
  test("malformed sequence calls are rejected before any writes", async () => {
    const result = await h.client.callTool("sequence", {
      steps: [
        {
          tool: "execute_command",
          type: "execute",
          command: "say should_not_run",
        },
        { tool: "blocks", type: "setblock", x: 0, y: 64, z: 0 },
      ],
    });
    expect(result.isError).toBe(true);
    expect(h.world.commandLog.some((c) => c.includes("should_not_run"))).toBe(
      false
    );
  });
  test("unsupported player and world metadata is null", async () => {
    const info = await h.client.callTool("player", {
      action: "get_info",
      player_name: "Gaby",
    });
    expect(info.raw.result?.["structuredContent"]).toMatchObject({
      data: { result: { uuid: null, xuid: null, deviceId: null } },
    });
    const ping = await h.client.callTool("player", {
      action: "get_ping",
      player_name: "Gaby",
    });
    expect(ping.text).toContain("unavailable");
    expect(ping.raw.result?.["structuredContent"]).toMatchObject({
      data: { result: null },
    });
    const world = await h.client.callTool("world", {
      action: "get_world_info",
    });
    expect(world.raw.result?.["structuredContent"]).toMatchObject({
      data: { result: { averagePing: null, maxPlayers: null } },
    });
  });
});

test("wait runs exactly once, zero is honored, retries preserve their result", async () => {
  const delays: number[] = [];
  let attempts = 0;
  const result = await runSequence(
    [
      { type: "wait", wait_time: 2 },
      { type: "wait", wait_time: 0 },
      { type: "get", on_error: "retry", retry_count: 1 },
    ],
    async () =>
      ++attempts === 1
        ? { success: false, retryable: true }
        : { success: true, data: { actual: 42 } },
    async (seconds) => {
      delays.push(seconds);
    }
  );
  expect(result.success).toBe(true);
  expect(delays).toEqual([2, 0, 0.5]);
  expect(result.data).toMatchObject({
    results: [
      { attempts: 1 },
      { attempts: 1 },
      { attempts: 2, data: { actual: 42 } },
    ],
  });
});
