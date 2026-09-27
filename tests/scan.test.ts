import { expect, test, describe } from "bun:test";
import type { World, BlockQueryOpArgs } from "../src/types/minecraft.js";
import { ScanTool } from "../src/tools/core/scan.js";

/** Fake world: records blockQueryOp scans, returns a fixed block per coord. */
function makeTool(
  blockAt: (l: { x: number; y: number; z: number }) => {
    block: string | null;
    loaded?: boolean;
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
  tool.setSocketBEInstances(world);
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
    expect(result["paletteStates"]).toEqual([
      {},
      { weirdo_direction: 2, upside_down_bit: false },
    ]);
    // Cells are grouped by permutation: one entry holding all 4 positions.
    expect(result["cells"]).toEqual([
      {
        block: "minecraft:oak_stairs",
        states: { weirdo_direction: 2, upside_down_bit: false },
        positions: [
          [0, 64, 0],
          [1, 64, 0],
          [0, 64, 1],
          [1, 64, 1],
        ],
      },
    ]);
  });

  test("probe groups cells per permutation and omits empty states", async () => {
    const { tool } = makeTool((l) =>
      l.x === 0
        ? { block: "minecraft:stone", states: {} }
        : {
            block: "minecraft:oak_log",
            states: { pillar_axis: l.z === 0 ? "x" : "y" },
          }
    );

    const res = await tool.execute({
      action: "probe",
      x: 0,
      y: 64,
      z: 0,
      x2: 1,
      y2: 64,
      z2: 1,
    });

    const result = (res.data as Record<string, unknown>)["result"] as Record<
      string,
      unknown
    >;
    const cells = result["cells"] as Array<Record<string, unknown>>;
    expect(cells).toHaveLength(3);
    expect(cells).toContainEqual({
      block: "minecraft:stone",
      positions: [
        [0, 64, 0],
        [0, 64, 1],
      ],
    });
    expect(cells).toContainEqual({
      block: "minecraft:oak_log",
      states: { pillar_axis: "x" },
      positions: [[1, 64, 0]],
    });
    expect(cells).toContainEqual({
      block: "minecraft:oak_log",
      states: { pillar_axis: "y" },
      positions: [[1, 64, 1]],
    });
  });

  test("probe separates loaded air from unknown and exports explicit air", async () => {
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
    // Known air stays in palette/voxels but is omitted from the cells list.
    expect(result["cells"]).toEqual([
      { block: "minecraft:stone", positions: [[0, 64, 0]] },
    ]);
    expect(stats["air"]).toBe(1);
    expect(stats["unknown"]).toBe(0);
    expect(result["air_mode"]).toBe("place");
    expect(result["palette"]).toContain("minecraft:air");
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
    expect(stats["filtered"]).toBe(1);
    expect(stats["unknown"]).toBe(0);
  });

  test("unloaded cells preserve destination blocks and are not known air", async () => {
    const { tool } = makeTool((l) => ({
      block: l.x ? "minecraft:air" : null,
      loaded: l.x !== 0,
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
    const result = (res.data as { result: Record<string, unknown> }).result;
    expect(result.stats).toMatchObject({
      cells: 2,
      matched: 0,
      air: 1,
      filtered: 0,
      unknown: 1,
    });
    expect(result.voxels).toEqual([
      [1, 0],
      [1, 1],
    ]);
    expect(result.palette).toEqual(["", "minecraft:air"]);
  });

  test("scan uses bounded 512-cell batches", async () => {
    const { tool, scanCalls } = makeTool(() => ({
      block: "minecraft:stone",
      states: {},
    }));
    const res = await tool.execute({
      action: "probe",
      x: 0,
      y: 64,
      z: 0,
      x2: 29,
      y2: 64,
      z2: 19,
    });
    expect(res.success).toBe(true);
    expect(scanCalls.map((c) => c.locations?.length)).toEqual([512, 88]);
    expect(
      (res.data as { result: { stats: { scanCalls: number } } }).result.stats
        .scanCalls
    ).toBe(2);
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
      (cells[0]!["states"] as Record<string, unknown>)["pillar_axis"]
    ).toBe("y");
  });
});

/** Fake world with a player, entities, heightmap + scan ops. */
function makeSceneTool(): ScanTool {
  const player = {
    name: "Gaby",
    getLocation: async () => ({ x: 2.5, y: 65, z: 2.5 }),
    query: async () => ({ yRot: 180, xRot: 0 }),
  };
  const blockAt = (l: { x: number; y: number; z: number }) => {
    if (l.y === 64) return "minecraft:grass_block";
    if (
      l.y >= 65 &&
      l.y <= 67 &&
      (l.x === 0 || l.x === 4) &&
      l.z >= 0 &&
      l.z <= 4
    )
      return "minecraft:oak_planks";
    return "minecraft:air";
  };
  const world = {
    localPlayer: player,
    getPlayers: async () => [player],
    runCommand: async () => ({ statusCode: 0, statusMessage: "" }),
    entityOp: async () => ({
      statusCode: 0,
      statusMessage: "",
      data: {
        entities: [
          { typeId: "minecraft:zombie", location: { x: 1.5, y: 65, z: 1.5 } },
          {
            typeId: "minecraft:player",
            location: { x: 2.5, y: 65, z: 2.5 },
            nameTag: "Gaby",
          },
          { typeId: "minecraft:cow", location: { x: 900, y: 65, z: 900 } },
        ],
        truncated: false,
      },
    }),
    blockQueryOp: async (args: BlockQueryOpArgs) => {
      if (args.op === "heightmap") {
        return {
          statusCode: 0,
          statusMessage: "",
          data: {
            columns: (args.columns ?? []).map((c) =>
              c.x < 2
                ? {
                    x: c.x,
                    z: c.z,
                    y: 64,
                    blockName: "minecraft:water",
                    groundY: 62,
                    groundBlock: "minecraft:sand",
                  }
                : {
                    x: c.x,
                    z: c.z,
                    y: 64,
                    blockName: "minecraft:grass_block",
                  }
            ),
          },
        };
      }
      return {
        statusCode: 0,
        statusMessage: "",
        data: {
          blocks: (args.locations ?? []).map((l) => ({
            ...l,
            block: blockAt(l),
            states: {},
          })),
        },
      };
    },
  } as unknown as World;
  const tool = new ScanTool();
  tool.setSocketBEInstances(world);
  return tool;
}

describe("ScanTool images", () => {
  test("heightmap attaches a PNG and summarizes instead of ASCII maps", async () => {
    const res = await makeSceneTool().execute({
      action: "heightmap",
      x: 0,
      z: 0,
      x2: 5,
      z2: 5,
    });
    expect(res.success).toBe(true);
    expect(res.images).toHaveLength(1);
    expect(res.images![0]!.mimeType).toBe("image/png");
    expect(
      Buffer.from(res.images![0]!.data, "base64").subarray(1, 4).toString()
    ).toBe("PNG");
    expect(res.message).toContain(
      "Surface: grass_block 67%, water 33% (water up to 2 deep)"
    );
    expect(res.message).toContain("facing N");
    // The zombie is in bounds; the far cow and the player's own entity aren't listed.
    expect(res.message).toContain("Entities: 1 zombie(hostile)\n");
    expect(res.message).not.toContain("cow");
    expect(res.message).not.toContain("RELIEF");
    const result = (res.data as Record<string, unknown>)["result"] as Record<
      string,
      unknown
    >;
    expect(result["relief"]).toBeUndefined();
  });

  test("heightmap image:false keeps the ASCII maps and skips images", async () => {
    const res = await makeSceneTool().execute({
      action: "heightmap",
      x: 0,
      z: 0,
      x2: 5,
      z2: 5,
      image: false,
    });
    expect(res.images).toBeUndefined();
    expect(res.message).toContain("RELIEF");
    expect(res.message).toContain("MATERIAL");
  });

  test("structure defaults to images and factual counts without heuristic or ASCII text", async () => {
    const res = await makeSceneTool().execute({
      action: "structure",
      radius: 4,
      up: 4,
      down: 2,
      views: ["iso", "top", "north", "bogus"],
    });
    expect(res.success).toBe(true);
    expect(res.images).toHaveLength(3);
    expect(res.message).toContain("Samples:");
    expect(res.message).not.toContain("CROSS-SECTION");
    expect(res.message).not.toContain("windows:");
    expect(res.message).not.toContain("SUMMARY");
    expect(res.message).not.toContain("FLOOR PLANS");
    expect(res.message).toContain("Ignored unknown views: bogus");
    const result = (res.data as Record<string, unknown>)["result"] as Record<
      string,
      unknown
    >;
    expect(result["analysis"]).toBeUndefined();
    expect(result["bounds"]).toBeDefined();
    expect(result["section"]).toBeUndefined();
    expect(result["summary"]).toBeUndefined();
    expect(result["bbox"]).toBeDefined();
  });

  test("structure options independently enable analysis, ASCII, and detailed plans", async () => {
    for (const options of [
      { analysis: true },
      { ascii: true },
      { detail: true },
      { analysis: true, ascii: true, detail: true },
      {},
    ]) {
      const res = await makeSceneTool().execute({
        action: "structure",
        radius: 4,
        up: 4,
        down: 2,
        image: false,
        ...options,
      });
      expect(res.success).toBe(true);
      expect(res.images).toBeUndefined();
      expect(res.message?.includes("windows:")).toBe(options.analysis === true);
      expect(res.message?.includes("Architectural analysis (heuristic")).toBe(
        options.analysis === true
      );
      expect(res.message?.includes("CROSS-SECTION")).toBe(
        options.ascii === true || options.detail === true
      );
      expect(res.message?.includes("FLOOR PLANS")).toBe(
        options.detail === true
      );
      const result = (res.data as Record<string, unknown>)["result"] as Record<
        string,
        unknown
      >;
      expect(result["analysis"] !== undefined).toBe(options.analysis === true);
      expect(result["section"]).toBeUndefined();
    }
  });

  test("structure cutaways retain image output without enabling analysis", async () => {
    const res = await makeSceneTool().execute({
      action: "structure",
      radius: 4,
      up: 4,
      down: 2,
      cut_y: 65,
      views: ["iso", "top"],
    });
    expect(res.images).toHaveLength(2);
    expect(res.message).toContain("CUT Y<=65");
    expect(res.message).not.toContain("windows:");
    expect(res.message).not.toContain("CROSS-SECTION");
  });

  test("scan sequences forward explicit structure output options", async () => {
    const res = await makeSceneTool().execute({
      action: "sequence",
      steps: [
        {
          type: "structure",
          radius: 4,
          up: 4,
          down: 2,
          image: false,
          analysis: true,
          ascii: true,
        },
      ],
    });
    expect(res.success).toBe(true);
    expect(res.message).toContain("Architectural analysis (heuristic");
    expect(res.message).toContain("CROSS-SECTION");
    expect(res.message).not.toContain("FLOOR PLANS");
  });

  test("structure with no coordinates centers on the player's feet block", async () => {
    // Player feet at y=65 (standing on the y=64 floor); walls run 65..67.
    const res = await makeSceneTool().execute({
      action: "structure",
      radius: 4,
      up: 4,
      down: 2,
      image: false,
    });
    const result = (res.data as Record<string, unknown>)["result"] as Record<
      string,
      unknown
    >;
    expect(result["bbox"]).toEqual({
      x0: 0,
      y0: 65,
      z0: 0,
      x1: 4,
      y1: 67,
      z1: 4,
    });
    // Box is feet-2..feet+4 = 63..69, so the walls fit with room above.
    expect(res.message).not.toContain("EXCEEDS PROBE BOX");
  });

  test("probe only renders when image:true", async () => {
    const tool = makeSceneTool();
    const box = { action: "probe", x: 0, y: 64, z: 0, x2: 4, y2: 67, z2: 4 };
    expect((await tool.execute(box)).images).toBeUndefined();
    const withImage = await tool.execute({ ...box, image: true, cut_y: 65 });
    expect(withImage.images).toHaveLength(1);
    expect(withImage.message).toContain("ISO FROM SE  CUT Y<=65");
  });
});
