import { describe, expect, test } from "bun:test";
import type { World } from "../src/types/minecraft.js";
import { SchematicTool } from "../src/tools/core/schematic.js";
import type {
  BlockWriteOperation,
  BlockWriteReceipt,
} from "../src/types/block-writes.js";

type States = Record<string, string | number | boolean>;
type Block = { block: string; states: States };
type Pos = { x: number; y: number; z: number };
const key = (p: Pos) => `${p.x},${p.y},${p.z}`;

function fixture(batched = false) {
  const blocks = new Map<string, Block>();
  const unknown = new Set<string>();
  const writes: Array<Pos & Block> = [];
  const setBlock = async (
    p: Pos,
    block: string,
    options?: { states?: States }
  ) => {
    const states = options?.states ?? {};
    if (
      states.upper_block_bit === true &&
      blocks.get(key({ ...p, y: p.y - 1 }))?.block !== block
    ) {
      throw new Error("upper half needs lower half");
    }
    blocks.set(key(p), { block, states });
    writes.push({ ...p, block, states });
  };
  const world = {
    runCommand: async () => ({
      statusCode: -1,
      statusMessage: "test does not need chunks",
    }),
    blockQueryOp: async (args) => ({
      statusCode: 0,
      statusMessage: "",
      data: {
        blocks: (args.locations ?? []).map((p) => ({
          ...p,
          ...(unknown.has(key(p))
            ? { block: null, loaded: false, states: {} }
            : {
                ...(blocks.get(key(p)) ?? {
                  block: "minecraft:air",
                  states: {},
                }),
                loaded: true,
              }),
        })),
      },
    }),
    setBlock,
    fillBlocks: async (from, to, block, options) => {
      let count = 0;
      for (let y = from.y; y <= to.y; y++)
        for (let z = from.z; z <= to.z; z++)
          for (let x = from.x; x <= to.x; x++) {
            await setBlock({ x, y, z }, block, options);
            count++;
          }
      return count;
    },
  } satisfies Partial<World> as unknown as World;
  const batches: BlockWriteOperation[][] = [];
  if (batched) {
    world.writeBlocks = async (operations, options) => {
      expect(options?.stopOnError).toBe(false);
      batches.push(operations);
      const receipts: BlockWriteReceipt[] = [];
      for (const operation of operations) {
        try {
          const placed = await world.fillBlocks(
            operation.from,
            operation.to,
            operation.blockId,
            operation.states ? { states: operation.states } : undefined
          );
          receipts.push({ success: true, placed });
        } catch (error) {
          receipts.push({ success: false, error: String(error) });
        }
      }
      return receipts;
    };
  }
  const schematic = new SchematicTool();
  schematic.setSocketBEInstances(world);
  return { blocks, writes, unknown, schematic, batches, world };
}

describe("stateful schematic capture and placement", () => {
  test("unacknowledged batches preserve prior counts without replaying a schematic", async () => {
    const f = fixture(true);
    const commands: string[] = [];
    f.world.runCommand = async (command) => {
      commands.push(command);
      return { statusCode: 0, statusMessage: "ok" };
    };
    f.world.blockQueryOp = async () => ({
      statusCode: 0,
      statusMessage: "ok",
      data: { loaded: true },
    });
    let calls = 0;
    f.world.writeBlocks = async (operations) => {
      calls++;
      if (calls === 2) throw new Error("Connection lost after dispatch");
      return operations.map(() => ({ success: true, placed: 1 }));
    };
    const result = await f.schematic.execute({
      regions: Array.from({ length: 65 }, (_, i) => ({
        x: i * 2,
        y: 64,
        z: i * 2,
        block: "stone",
      })),
    });
    expect(result.success).toBe(false);
    expect(result.data).toMatchObject({
      placedTotal: 64,
      requestedTotal: 65,
      placementUncertain: true,
    });
    expect(calls).toBe(2);
    expect(commands).toHaveLength(2);
    expect(commands[1]).toStartWith("tickingarea remove");
    expect(result.message).toContain("additional blocks may have been placed");
  });

  for (const form of ["voxels", "regions"] as const) {
    test(`${form} preserves stairs, logs, slabs, both door halves and known air`, async () => {
      const f = fixture(true);
      const source: Array<Pos & Block> = [
        {
          x: 10,
          y: 64,
          z: 20,
          block: "minecraft:oak_stairs",
          states: { weirdo_direction: 2, upside_down_bit: false },
        },
        {
          x: 11,
          y: 64,
          z: 20,
          block: "minecraft:oak_stairs",
          states: { upside_down_bit: false, weirdo_direction: 3 },
        },
        {
          x: 12,
          y: 64,
          z: 20,
          block: "minecraft:oak_log",
          states: { pillar_axis: "x" },
        },
        {
          x: 13,
          y: 64,
          z: 20,
          block: "minecraft:oak_slab",
          states: { "minecraft:vertical_half": "top" },
        },
        {
          x: 14,
          y: 64,
          z: 20,
          block: "minecraft:wooden_door",
          states: {
            upper_block_bit: false,
            direction: 1,
            door_hinge_bit: true,
            open_bit: false,
          },
        },
        {
          x: 14,
          y: 65,
          z: 20,
          block: "minecraft:wooden_door",
          states: {
            upper_block_bit: true,
            direction: 1,
            door_hinge_bit: true,
            open_bit: false,
          },
        },
      ];
      for (const p of source)
        f.blocks.set(key(p), { block: p.block, states: p.states });
      // Unknown must remain untouched; known air must remove this destination stone.
      f.unknown.add("15,64,20");
      f.blocks.set("105,70,200", {
        block: "minecraft:diamond_block",
        states: {},
      });
      f.blocks.set("105,71,200", { block: "minecraft:stone", states: {} });
      const scanned = await f.schematic.execute({
        action: "capture",
        bounds: { min: { x: 10, y: 64, z: 20 }, max: { x: 15, y: 65, z: 20 } },
      });
      const data = (
        scanned.data as { result: Parameters<SchematicTool["execute"]>[0] }
      ).result;
      expect(
        data.palette!.filter((b) => b === "minecraft:oak_stairs")
      ).toHaveLength(2);
      const input = { ...data, origin: { x: 100, y: 70, z: 200 } };
      if (form === "voxels") delete input.regions;
      else {
        delete input.voxels;
        delete input.palette;
        delete input.paletteStates;
      }
      expect((await f.schematic.execute(input)).success).toBe(true);
      expect(f.batches).toHaveLength(1);
      for (const p of source)
        expect(
          f.blocks.get(key({ x: p.x + 90, y: p.y + 6, z: p.z + 180 }))
        ).toEqual({ block: p.block, states: p.states });
      expect(f.blocks.get("105,70,200")?.block).toBe("minecraft:diamond_block");
      expect(f.blocks.get("105,71,200")?.block).toBe("minecraft:air");
    });
  }

  test("legacy string palettes still skip air; explicit place clears it", async () => {
    const f = fixture();
    f.blocks.set("0,64,0", { block: "minecraft:stone", states: {} });
    const input = {
      origin: { y: 64 },
      palette: ["minecraft:air", "dirt", "skip"],
      size: [3, 1, 1],
      voxels: [
        [1, 0],
        [1, 1],
        [1, 2],
      ],
    };
    expect((await f.schematic.execute(input)).success).toBe(true);
    expect(f.blocks.get("0,64,0")?.block).toBe("minecraft:stone");
    expect(
      (await f.schematic.execute({ ...input, air_mode: "place" })).success
    ).toBe(true);
    expect(f.blocks.get("0,64,0")?.block).toBe("minecraft:air");
    expect(f.blocks.has("2,64,0")).toBe(false);
  });

  test("identical state maps with different key order share one fill", async () => {
    const f = fixture();
    const res = await f.schematic.execute({
      regions: [
        {
          x: 0,
          y: 64,
          z: 0,
          block: "oak_stairs",
          states: { weirdo_direction: 2, upside_down_bit: false },
        },
        {
          x: 1,
          y: 64,
          z: 0,
          block: "oak_stairs",
          states: { upside_down_bit: false, weirdo_direction: 2 },
        },
      ],
    });
    expect(res.data).toMatchObject({ fillOps: 1, requestedTotal: 2 });
    expect(f.writes.every((w) => w.states.weirdo_direction === 2)).toBe(true);
  });

  test("capture is read-only, reports coverage and rejects placement arguments", async () => {
    const f = fixture();
    const bounds = { min: { x: 0, y: 64, z: 0 }, max: { x: 0, y: 64, z: 0 } };
    const captured = await f.schematic.execute({ action: "capture", bounds });
    expect(captured.success).toBe(true);
    expect(captured.data).toMatchObject({
      action: "capture",
      bounds,
      coverage: { complete: true },
      result: {
        origin: bounds.min,
        air_mode: "place",
        palette: ["", "minecraft:air"],
      },
    });
    expect(f.writes).toHaveLength(0);
    expect((await f.schematic.execute({ action: "capture" })).success).toBe(
      false
    );
    expect(
      (await f.schematic.execute({ action: "capture", bounds, origin: {} }))
        .success
    ).toBe(false);
    expect((await f.schematic.execute({ bounds })).success).toBe(false);
    expect(
      (
        await f.schematic.execute({
          action: "capture",
          bounds: { ...bounds, min: { ...bounds.min, y: 320 } },
        })
      ).success
    ).toBe(false);
    expect(f.writes).toHaveLength(0);
    expect(
      f.schematic.nativeInputSchema.safeParse({
        action: "capture",
        bounds,
        dimension: "minecraft:nether",
      }).success
    ).toBe(false);
  });
});
