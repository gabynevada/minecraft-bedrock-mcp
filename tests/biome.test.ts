import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { startHarness, type Harness } from "./helpers/harness.js";
import { makePlayer } from "./helpers/fake-world.js";
import { BiomeTool } from "../src/tools/core/biome.js";
import { PackBridge } from "../src/transport/pack-bridge.js";
import type { World } from "../src/types/minecraft.js";
import {
  bearing,
  normalizeBiomeQuery,
  resolveBiome,
  searchSizes,
} from "../src/utils/biome.js";

const BIOMES = [
  { id: "minecraft:cherry_grove", tags: ["overworld"] },
  { id: "minecraft:jungle", tags: ["overworld", "jungle"] },
  { id: "minecraft:bamboo_jungle", tags: ["overworld", "jungle"] },
  { id: "minecraft:mushroom_island", tags: ["overworld"] },
  { id: "minecraft:hell", tags: ["nether"] },
];

describe("biome helpers", () => {
  test("normalizes display names and namespaces", () => {
    expect(normalizeBiomeQuery(" Cherry Grove ")).toBe("cherry_grove");
    expect(normalizeBiomeQuery("minecraft:Bamboo-Jungle")).toBe(
      "bamboo_jungle"
    );
  });

  test("resolves exact ids, Java names and unique fragments", () => {
    expect(resolveBiome("jungle", BIOMES).biome?.id).toBe("minecraft:jungle");
    expect(resolveBiome("mushroom_fields", BIOMES).biome?.id).toBe(
      "minecraft:mushroom_island"
    );
    expect(resolveBiome("Nether Wastes", BIOMES).biome?.id).toBe(
      "minecraft:hell"
    );
    expect(resolveBiome("cherry", BIOMES).biome?.id).toBe(
      "minecraft:cherry_grove"
    );
  });

  test("suggests instead of guessing", () => {
    const fragment = resolveBiome("jung", BIOMES);
    expect(fragment.biome).toBeNull();
    expect(fragment.suggestions).toEqual([
      "minecraft:bamboo_jungle",
      "minecraft:jungle",
    ]);
    const typo = resolveBiome("chery_grov", BIOMES);
    expect(typo.biome).toBeNull();
    expect(typo.suggestions).toContain("minecraft:cherry_grove");
  });

  test("bearing uses Minecraft north (-Z)", () => {
    expect(bearing({ x: 0, z: 0 }, { x: 0, z: -100 })).toEqual({
      distance: 100,
      degrees: 0,
      compass: "N",
    });
    expect(bearing({ x: 0, z: 0 }, { x: 100, z: 100 }).compass).toBe("SE");
    expect(bearing({ x: 0, z: 0 }, { x: -100, z: 0 }).degrees).toBe(270);
  });

  test("search sizes double up to the requested radius", () => {
    expect(searchSizes(2048)).toEqual([512, 1024, 2048, 4096]);
    expect(searchSizes(1500)).toEqual([512, 1024, 2048, 3000]);
    expect(searchSizes(100)).toEqual([200]);
  });
});

describe("biome tool", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({
      world: {
        players: [makePlayer("Gaby", { location: { x: 0, y: 70, z: 0 } })],
      },
    });
  });
  afterAll(async () => {
    await h?.stop();
  });
  beforeEach(() => {
    h.world.biomeSites = [];
  });

  async function call(args: Record<string, unknown>) {
    const r = await h.client.callTool("biome", args);
    return {
      ...r,
      data: (
        r.raw.result?.["structuredContent"] as {
          data?: Record<string, unknown>;
        }
      )?.data,
    };
  }

  test("locate widens the search until the first hit", async () => {
    h.world.biomeSites.push({
      biome: "minecraft:cherry_grove",
      dimension: "overworld",
      location: { x: 600, y: 90, z: -100 },
    });
    const r = await call({ op: "locate", biome: "Cherry Grove" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain(
      "Nearest minecraft:cherry_grove: 608 blocks E, x 600, z -100 in overworld"
    );
    expect(r.data).toMatchObject({
      found: true,
      dimension: "overworld",
      location: { x: 600, z: -100 },
      origin: { x: 0, y: 70, z: 0 },
      bearing: { compass: "E" },
      // 512, 1024, 2048, then one round of four tiles that finds nothing nearer.
      searches: 7,
    });
  });

  test("refinement finds a nearer region a coarse box missed", async () => {
    h.world.biomeSites.push(
      {
        biome: "minecraft:cherry_grove",
        dimension: "overworld",
        location: { x: 1200, y: 90, z: 1200 },
      },
      {
        biome: "minecraft:cherry_grove",
        dimension: "overworld",
        location: { x: 0, y: 90, z: -900 },
        maxBox: 2000,
      }
    );
    const r = await call({ op: "locate", biome: "cherry_grove" });
    expect(r.data).toMatchObject({
      location: { x: 0, z: -900 },
      distance: 900,
      bearing: { compass: "N" },
      searches: 12,
    });
  });

  test("a match in an unloaded chunk is reported without a surface height", async () => {
    // Nothing is built at the match, so the pack cannot tell the height there.
    h.world.biomeSites.push({
      biome: "minecraft:cherry_grove",
      dimension: "overworld",
      location: { x: 600, y: 90, z: -100 },
    });
    const r = await call({ op: "locate", biome: "cherry_grove" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Surface height unknown until that chunk loads");
    expect(r.data).toMatchObject({
      found: true,
      location: { x: 600, z: -100 },
      surfaceY: null,
    });
  });

  test("a match in a loaded chunk includes its surface height", async () => {
    h.world.setBlockDirect(600, 71, -100, "minecraft:grass_block");
    h.world.biomeSites.push({
      biome: "minecraft:cherry_grove",
      dimension: "overworld",
      location: { x: 600, y: 90, z: -100 },
    });
    const r = await call({ op: "locate", biome: "cherry_grove" });
    expect(r.data).toMatchObject({ surfaceY: 72 });
    h.world.setBlockDirect(600, 71, -100, "minecraft:air");
  });

  test("not found within the radius is an answer, not an error", async () => {
    const r = await call({
      op: "locate",
      biome: "cherry_grove",
      x: 10,
      z: 10,
      max_radius: 300,
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("No minecraft:cherry_grove within 300 blocks");
    expect(r.data).toMatchObject({
      found: false,
      searchedRadius: 300,
      searches: 2,
    });
  });

  test("unknown names return suggestions", async () => {
    const r = await call({ op: "locate", biome: "chery grove" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Did you mean: minecraft:cherry_grove");
    const bad = await call({ op: "locate", biome: "volcano" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("Unknown biome");
  });

  test("Nether biomes search the Nether from coordinates", async () => {
    h.world.biomeSites.push({
      biome: "minecraft:hell",
      dimension: "nether",
      location: { x: -40, y: 64, z: 0 },
    });
    const fromPlayer = await call({ op: "locate", biome: "nether_wastes" });
    expect(fromPlayer.isError).toBe(true);
    expect(fromPlayer.text).toContain("is in overworld, not nether");
    const r = await call({ op: "locate", biome: "nether_wastes", x: 0, z: 0 });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ dimension: "nether", distance: 40 });
  });

  test("origin must be unambiguous with several players online", async () => {
    const two = await startHarness({
      world: { players: [makePlayer("Gaby"), makePlayer("Mateo")] },
    });
    try {
      const r = await two.client.callTool("biome", { op: "get" });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("Several players online (Gaby, Mateo)");
      const named = await two.client.callTool("biome", {
        op: "get",
        player: "Mateo",
      });
      expect(named.isError).toBe(false);
    } finally {
      await two.stop();
    }
  });

  test("get reports the biome at the origin", async () => {
    const r = await call({ op: "get" });
    expect(r.isError).toBe(false);
    expect(
      (r.raw.result!["structuredContent"] as { message: string }).message
    ).toStartWith("Biome at (0, 70, 0) in overworld: minecraft:plains");
  });

  test("list filters by id fragment or tag", async () => {
    const r = await call({ op: "list", filter: "nether" });
    expect(r.isError).toBe(false);
    expect(r.data?.["biomes"]).toEqual([
      { id: "minecraft:hell", tags: ["nether", "nether_wastes"] },
    ]);
  });
});

test("an unusable biome list is refused and asked for again", async () => {
  const replies: unknown[] = [null, {}, { biomes: [] }, { biomes: BIOMES }];
  let asked = 0;
  const tool = new BiomeTool();
  tool.setWorld({
    connectedAt: "2026-12-23T00:00:00.000Z",
    biomeOp: async () => ({
      statusCode: 0,
      statusMessage: "",
      data: replies[asked++],
    }),
  } as unknown as World);
  for (let i = 0; i < 3; i++) {
    const r = await tool.execute({ op: "list" });
    expect(r.success).toBe(false);
    expect(r.message).toContain("no usable biome list");
  }
  expect((await tool.execute({ op: "list" })).success).toBe(true);
  // A good list is kept.
  expect((await tool.execute({ op: "list" })).success).toBe(true);
  expect(asked).toBe(4);
});

test("an old pack without the biomes capability gets a clear error", async () => {
  const port = 9937;
  const bridge = new PackBridge(port, 1000);
  bridge.start();
  try {
    await fetch(`http://localhost:${port}/api/hello`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packVersion: "1.0.0",
        worldName: "Old",
        localPlayer: null,
        players: [],
      }),
    });
    const r = await bridge.biomeOp({ op: "list" });
    expect(r.statusCode).toBe(-1);
    expect(r.statusMessage).toContain("rebuild and redeploy");
  } finally {
    bridge.stop();
  }
});
