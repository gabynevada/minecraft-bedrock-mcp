import { expect, test, describe } from "bun:test";
import type { World, BlockQueryOpArgs } from "../src/types/minecraft.js";
import { ScanTool } from "../src/tools/core/scan.js";

/** Fake world: records blockQueryOp scans, returns a fixed block per coord. */
function makeTool(
  blockAt: (l: { x: number; y: number; z: number }) => {
    block: string;
    states: Record<string, string | number | boolean>;
  }
): { tool: ScanTool; scanCalls: BlockQueryOpArgs[] } {
  const scanCalls: BlockQueryOpArgs[] = [];
  const world = {
    runCommand: async () => ({ statusCode: 0, statusMessage: "" }),
    blockQueryOp: async (args: BlockQueryOpArgs) => {
      scanCalls.push(args);
      return {
        statusCode: 0,
        statusMessage: "",
        data: {
          blocks: (args.locations ?? []).map((l) => ({
            x: l.x,
            y: l.y,
            z: l.z,
            ...blockAt(l),
          })),
        },
      };
    },
  } as unknown as World;
  const tool = new ScanTool();
  tool.setSocketBEInstances(world, null);
  return { tool, scanCalls };
}

describe("ScanTool probe/column rewrite", () => {
  test("probe uses blockQueryOp scan (no /testforblock) and captures states", async () => {
    const { tool, scanCalls } = makeTool(() => ({
      block: "minecraft:oak_stairs",
      states: { weirdo_direction: 2, upside_down_bit: false },
    }));

    const res = await tool.execute({
      action: "probe",
      x: 0,
      y: 64,
      z: 0,
      x2: 1,
      y2: 64,
      z2: 1,
    });

    expect(res.success).toBe(true);
    expect(scanCalls.length).toBeGreaterThan(0);
    expect(scanCalls.every((c) => c.op === "scan")).toBe(true);

    const result = (res.data as Record<string, unknown>)["result"] as Record<
      string,
      unknown
    >;
    // 4 cells, all oak_stairs → palette has skip + oak_stairs.
    expect(result["palette"]).toEqual(["", "minecraft:oak_stairs"]);
    const cells = result["cells"] as Array<Record<string, unknown>>;
    expect(cells).toHaveLength(4);
    expect(
      (cells[0]?.["states"] as Record<string, unknown>)["weirdo_direction"]
    ).toBe(2);
  });

  test("probe works with no palette and treats air as skip", async () => {
    const { tool } = makeTool((l) => ({
      block: l.x === 0 ? "minecraft:stone" : "minecraft:air",
      states: {},
    }));

    const res = await tool.execute({
      action: "probe",
      x: 0,
      y: 64,
      z: 0,
      x2: 1,
      y2: 64,
      z2: 0,
    });

    expect(res.success).toBe(true);
    const result = (res.data as Record<string, unknown>)["result"] as Record<
      string,
      unknown
    >;
    const stats = result["stats"] as Record<string, number>;
    expect(stats["cells"]).toBe(2);
    expect(stats["matched"]).toBe(1); // only the stone cell
    const cells = result["cells"] as unknown[];
    expect(cells).toHaveLength(1);
  });

  test("palette acts as an advisory filter (non-palette blocks become skip)", async () => {
    const { tool } = makeTool(() => ({
      block: "minecraft:dirt",
      states: {},
    }));

    const res = await tool.execute({
      action: "probe",
      x: 0,
      y: 64,
      z: 0,
      x2: 0,
      y2: 64,
      z2: 0,
      palette: ["minecraft:stone"],
    });

    const result = (res.data as Record<string, unknown>)["result"] as Record<
      string,
      unknown
    >;
    const stats = result["stats"] as Record<string, number>;
    expect(stats["matched"]).toBe(0); // dirt not in palette → skip
  });

  test("column returns per-Y cells with states and needs no palette", async () => {
    const { tool } = makeTool(() => ({
      block: "minecraft:oak_log",
      states: { pillar_axis: "y" },
    }));

    const res = await tool.execute({
      action: "column",
      x: 5,
      y: 64,
      z: 5,
      y2: 66,
    });

    expect(res.success).toBe(true);
    const result = (res.data as Record<string, unknown>)["result"] as Record<
      string,
      unknown
    >;
    const cells = result["cells"] as Array<Record<string, unknown>>;
    expect(cells).toHaveLength(3);
    expect(
      (cells[0]?.["states"] as Record<string, unknown>)["pillar_axis"]
    ).toBe("y");
  });
});
