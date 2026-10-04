import { expect, test, describe } from "bun:test";
import type { World, PersistOpArgs } from "../src/types/minecraft.js";
import { PersistentDataTool } from "../src/tools/core/persistent-data.js";

function makeTool(
  handler: (args: PersistOpArgs) => {
    statusCode: number;
    statusMessage: string;
    data?: unknown;
  }
): { tool: PersistentDataTool; calls: PersistOpArgs[] } {
  const calls: PersistOpArgs[] = [];
  const world = {
    persistOp: async (args: PersistOpArgs) => {
      calls.push(args);
      return handler(args);
    },
  } as unknown as World;
  const tool = new PersistentDataTool();
  tool.setSocketBEInstances(world);
  return { tool, calls };
}

describe("PersistentDataTool", () => {
  test("set on world scope forwards key/value", async () => {
    const { tool, calls } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
      data: { set: true },
    }));
    const res = await tool.execute({
      op: "set",
      scope: "world",
      key: "quest_phase",
      value: "2",
    });
    expect(res.success).toBe(true);
    expect(calls[0]).toEqual({
      op: "set",
      scope: "world",
      key: "quest_phase",
      value: "2",
    });
  });

  test("player scope requires a player name", async () => {
    const { tool, calls } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
    }));
    const res = await tool.execute({ op: "get", scope: "player", key: "k" });
    expect(res.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("objects are JSON-serialized on set and parsed back on get", async () => {
    const { tool, calls } = makeTool((args) => {
      if (args.op === "set") {
        return { statusCode: 0, statusMessage: "", data: { set: true } };
      }
      return {
        statusCode: 0,
        statusMessage: "",
        data: { value: args.key === "home" ? '{"x":1,"z":2}' : null },
      };
    });

    const setRes = await tool.execute({
      op: "set",
      scope: "world",
      key: "home",
      value: { x: 1, z: 2 },
    });
    expect(setRes.success).toBe(true);
    expect(calls[0]?.value).toBe('{"x":1,"z":2}');

    const getRes = await tool.execute({
      op: "get",
      scope: "world",
      key: "home",
    });
    expect((getRes.data as Record<string, unknown>)["value"]).toEqual({
      x: 1,
      z: 2,
    });
  });

  test("get of an unset key reports null", async () => {
    const { tool } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
      data: { value: null },
    }));
    const res = await tool.execute({ op: "get", scope: "world", key: "nope" });
    expect(res.success).toBe(true);
    expect(res.message).toContain("unset");
  });

  test("list_keys reports the key count", async () => {
    const { tool } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
      data: { keys: ["a", "b", "c"] },
    }));
    const res = await tool.execute({ op: "list_keys", scope: "world" });
    expect(res.message).toContain("3");
  });

  test("rejects a value over 32 KiB before any round-trip", async () => {
    const { tool, calls } = makeTool(() => ({
      statusCode: 0,
      statusMessage: "",
    }));
    const res = await tool.execute({
      op: "set",
      scope: "world",
      key: "big",
      value: "x".repeat(33 * 1024),
    });
    expect(res.success).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

test("invalid non-JSON values and irrelevant fields never reach the world", async () => {
  const { tool, calls } = makeTool(() => ({
    statusCode: 0,
    statusMessage: "ok",
  }));
  const cycle: Record<string, unknown> = {};
  cycle["self"] = cycle;
  for (const value of [
    NaN,
    Infinity,
    1n,
    { nested: undefined },
    { nested: () => 1 },
    cycle,
  ]) {
    expect(
      (await tool.execute({ op: "set", scope: "world", key: "bad", value }))
        .success
    ).toBe(false);
  }
  for (const args of [
    { op: "set", scope: "world", key: "key", value: 1, player: "ignored" },
    { op: "list_keys", scope: "world", key: "ignored" },
    { op: "get", scope: "player", key: "key" },
  ])
    expect((await tool.execute(args)).success).toBe(false);
  expect(calls).toHaveLength(0);
});
