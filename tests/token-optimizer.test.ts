import { expect, test, describe } from "bun:test";
import {
  summarizeBlockData,
  summarizeEntities,
  optimizeBuildResult,
  optimizeCommandResult,
  progressiveDisclose,
  estimateTokens,
  checkResponseSize,
} from "../src/utils/token-optimizer.js";

describe("estimateTokens", () => {
  test("empty string costs nothing", () => {
    expect(estimateTokens("")).toBe(0);
  });

  test("ASCII is roughly 4 characters per token", () => {
    expect(estimateTokens("a".repeat(40))).toBe(10);
  });

  test("non-ASCII (e.g. Japanese) is roughly 2 characters per token", () => {
    // 10 Japanese characters → ceil(10 / 2) = 5 tokens.
    expect(estimateTokens("あ".repeat(10))).toBe(5);
  });

  test("mixed text combines both rates", () => {
    // 4 ASCII (→1) + 4 non-ASCII (→2) = ceil(1 + 2) = 3.
    expect(estimateTokens("abcdああああ")).toBe(3);
  });
});

describe("checkResponseSize", () => {
  test("returns null when under the budget", () => {
    expect(checkResponseSize("small", 2000)).toBeNull();
  });

  test("warns when over the budget", () => {
    const warning = checkResponseSize("x".repeat(40), 1);
    expect(warning).not.toBeNull();
    expect(warning).toContain("Large response");
  });

  test("serializes non-string responses before measuring", () => {
    expect(checkResponseSize({ ok: true }, 2000)).toBeNull();
  });
});

describe("summarizeBlockData", () => {
  test("empty input returns a neutral summary", () => {
    expect(summarizeBlockData([])).toEqual({
      total: 0,
      byType: {},
      bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 },
      volume: 0,
    });
  });

  test("counts by type and computes the inclusive bounding volume", () => {
    const r = summarizeBlockData([
      { type: "stone", location: { x: 0, y: 0, z: 0 } },
      { type: "stone", location: { x: 1, y: 0, z: 0 } },
      { type: "dirt", location: { x: 1, y: 2, z: 3 } },
    ]);
    expect(r.total).toBe(3);
    expect(r.byType).toEqual({ stone: 2, dirt: 1 });
    expect(r.bounds).toEqual({
      minX: 0,
      maxX: 1,
      minY: 0,
      maxY: 2,
      minZ: 0,
      maxZ: 3,
    });
    // (1-0+1) * (2-0+1) * (3-0+1) = 2 * 3 * 4
    expect(r.volume).toBe(24);
  });

  test("falls back to typeId and 'unknown'", () => {
    const r = summarizeBlockData([
      { typeId: "minecraft:oak_log", position: { x: 5, y: 5, z: 5 } },
      { position: { x: 5, y: 5, z: 5 } },
    ]);
    expect(r.byType).toEqual({ "minecraft:oak_log": 1, unknown: 1 });
  });
});

describe("summarizeEntities", () => {
  test("buckets players, items, and mobs", () => {
    const r = summarizeEntities([
      { typeId: "minecraft:player" },
      { typeId: "minecraft:player" },
      { typeId: "minecraft:item" },
      { typeId: "minecraft:zombie" },
      { typeId: "minecraft:cow" },
    ]);
    expect(r.total).toBe(5);
    expect(r.players).toBe(2);
    expect(r.items).toBe(1);
    expect(r.mobs).toBe(2);
    expect(r.byType["minecraft:player"]).toBe(2);
  });

  test("empty input returns zeroed counters", () => {
    expect(summarizeEntities([])).toEqual({
      total: 0,
      byType: {},
      players: 0,
      mobs: 0,
      items: 0,
    });
  });
});

describe("optimizeBuildResult", () => {
  test("a failure passes through without a summary", () => {
    const r = optimizeBuildResult({ success: false, message: "boom" });
    expect(r).toEqual({ success: false, message: "boom" });
  });

  test("derives blocksPlaced and an optimization ratio", () => {
    const r = optimizeBuildResult({
      success: true,
      message: "done",
      data: {
        blocksPlaced: 100,
        buildTime: 42,
        optimizationStats: { before: 100, after: 25 },
      },
    });
    expect(r.summary?.blocksPlaced).toBe(100);
    expect(r.summary?.buildTime).toBe(42);
    expect(r.summary?.optimizationRatio).toBe("75.0% reduction (100 → 25)");
  });

  test("falls back to blocks.length when blocksPlaced is absent", () => {
    const r = optimizeBuildResult({
      success: true,
      data: { blocks: { length: 7 } },
    });
    expect(r.summary?.blocksPlaced).toBe(7);
  });

  test("omits the summary key when there is nothing to summarize", () => {
    const r = optimizeBuildResult({ success: true, data: {} });
    expect("summary" in r).toBe(false);
  });
});

describe("optimizeCommandResult", () => {
  test("null input is reported as a failure", () => {
    expect(optimizeCommandResult(null)).toEqual({
      success: false,
      summary: "No result data",
    });
  });

  test("statusCode 0 is success and carries the command through", () => {
    const r = optimizeCommandResult({
      statusCode: 0,
      command: "say hi",
      statusMessage: "ok",
    });
    expect(r.success).toBe(true);
    expect(r.command).toBe("say hi");
    expect(r.summary).toBe("Command executed successfully");
    expect(r.details?.status).toBe("ok");
  });

  test("an error marks failure and surfaces the error detail", () => {
    const r = optimizeCommandResult({ statusCode: -1, error: "bad block" });
    expect(r.success).toBe(false);
    expect(r.summary).toBe("Command failed");
    expect(r.details?.error).toBe("bad block");
  });

  test("successCount is appended to the summary", () => {
    const r = optimizeCommandResult({ successCount: 3 });
    expect(r.success).toBe(true);
    expect(r.summary).toContain("(3 operations)");
  });
});

describe("progressiveDisclose", () => {
  const data = Array.from({ length: 12 }, (_, i) => i);

  test("empty data returns an empty array regardless of level", () => {
    expect(progressiveDisclose([], "full")).toEqual([]);
  });

  test("summary returns a count and a hint instead of the data", () => {
    const r = progressiveDisclose(data, "summary");
    expect(r).toEqual({
      count: 12,
      hint: "Use detailLevel='basic' to see first 5 items, or 'full' for all 12 items",
    });
  });

  test("basic returns the first five items", () => {
    expect(progressiveDisclose(data, "basic")).toEqual([0, 1, 2, 3, 4]);
  });

  test("full returns everything", () => {
    expect(progressiveDisclose(data, "full")).toEqual(data);
  });

  test("defaults to summary when no level is given", () => {
    expect(progressiveDisclose(data)).toHaveProperty("count", 12);
  });
});
