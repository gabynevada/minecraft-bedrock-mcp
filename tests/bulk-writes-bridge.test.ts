import { describe, expect, test } from "bun:test";
import {
  PackBridge,
  type Task,
  type TaskResult,
} from "../src/transport/pack-bridge.js";
import type {
  BlockWriteOperation,
  BlockWriteReceipt,
} from "../src/types/block-writes.js";
import { FakeWorld } from "./helpers/fake-world.js";
import { writeBlockBatches } from "../src/utils/integration/bulk-writes.js";
import { UncertainBlockWriteError } from "../src/utils/integration/write-errors.js";
import type { World } from "../src/types/minecraft.js";

const operations: BlockWriteOperation[] = [
  {
    from: { x: 0, y: 64, z: 0 },
    to: { x: 0, y: 64, z: 0 },
    blockId: "minecraft:oak_log",
    states: { pillar_axis: "x" },
  },
  {
    from: { x: 1, y: 64, z: 0 },
    to: { x: 3, y: 64, z: 0 },
    blockId: "minecraft:oak_stairs",
    states: { weirdo_direction: 2, upside_down_bit: true },
  },
];

function fixture(bulk: boolean) {
  const bridge = new PackBridge(0);
  bridge["session"].features.bulkBlockWrites = bulk;
  const world = new FakeWorld();
  const sent: Task[] = [];
  bridge.enqueueTask = async (task) => {
    sent.push(task);
    return world.executeTask(task);
  };
  return { bridge, world, sent };
}

describe("bulk write adapter protocol", () => {
  test("negotiation extends only contiguous small writes and preserves receipt order", async () => {
    const small = Array.from({ length: 330 }, (_, i) => ({
      ...operations[0]!,
      from: { x: i, y: 64, z: 0 },
      to: { x: i, y: 79, z: 0 },
    }));
    const large = { ...small[0]!, to: { x: 0, y: 80, z: 0 } };
    for (const enabled of [false, true]) {
      const { bridge, sent } = fixture(true);
      bridge["session"].features.smallWriteBatches = enabled;
      const input = [...small, large, ...small.slice(0, 64)];
      const counts: number[] = [];
      await writeBlockBatches(bridge.world, input, (r, i) => {
        counts[i] = r.placed!;
      });
      const tasks = sent.filter((t) => t.type === "blockWriteBatchOp");
      expect(tasks.map((t) => t.operations.length)).toEqual(
        enabled ? [256, 74, 64, 1] : [64, 64, 64, 64, 64, 64, 11]
      );
      expect(
        tasks.every(
          (t) => t.smallWrites === (t.operations.length > 64 ? true : undefined)
        )
      ).toBe(true);
      expect(tasks.flatMap((t) => t.operations)).toEqual(input);
      expect(counts).toEqual(input.map((op) => (op === large ? 17 : 16)));
    }
  });

  test("rejects an oversized or mixed extended group before its first mutation", async () => {
    const { bridge, sent, world } = fixture(true);
    bridge["session"].features.smallWriteBatches = true;
    const small = Array.from({ length: 257 }, () => operations[0]!);
    const large = { ...small[0]!, to: { x: 16, y: 64, z: 0 } };
    for (const batch of [small, [...small.slice(0, 64), large]]) {
      await expect(bridge.world.writeBlocks(batch)).rejects.toThrow(
        "size or volume"
      );
      expect(
        world.executeTask({
          type: "blockWriteBatchOp",
          id: "bad",
          stopOnError: false,
          smallWrites: true,
          operations: batch,
        }).statusCode
      ).toBeLessThan(0);
    }
    expect(sent).toHaveLength(0);
    expect(world.getBlockDirect(0, 64, 0).block).toBe("minecraft:air");
  });

  test("a lost or invalid group preserves only earlier receipts and stops without replay", async () => {
    for (const scenario of ["lost", "truncated", "impossible", "missing"]) {
      const { bridge } = fixture(true);
      bridge["session"].features.smallWriteBatches = true;
      let calls = 0;
      bridge.enqueueTask = async (task) => {
        calls++;
        const receipts: BlockWriteReceipt[] = Array.from(
          { length: 256 },
          () => ({
            success: true,
            placed: 1,
          })
        );
        if (calls === 2) {
          if (scenario === "lost") throw new Error("Timed out after dispatch");
          if (scenario === "truncated") receipts.pop();
          if (scenario === "missing") delete receipts[0]!.placed;
          if (scenario === "impossible") receipts[0]!.placed = 2;
        }
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "",
          data: { receipts },
        };
      };
      const acknowledged: number[] = [];
      await expect(
        writeBlockBatches(
          bridge.world,
          Array.from({ length: 513 }, () => operations[0]!),
          (_, i) => acknowledged.push(i),
          false
        )
      ).rejects.toBeInstanceOf(UncertainBlockWriteError);
      expect(calls).toBe(2);
      expect(acknowledged).toEqual(Array.from({ length: 256 }, (_, i) => i));
    }
  });

  for (const bulk of [true, false]) {
    test(`${bulk ? "capable" : "legacy"} pack preserves counts and states`, async () => {
      const { bridge, world, sent } = fixture(bulk);
      const receipts = await bridge.world.writeBlocks(operations, {
        stopOnError: false,
      });
      expect(receipts).toEqual([
        { success: true, placed: 1 },
        { success: true, placed: 3 },
      ]);
      expect(sent.map((task) => task.type)).toEqual(
        bulk ? ["blockWriteBatchOp"] : ["blockWriteOp", "blockWriteOp"]
      );
      expect(world.getBlockDirect(0, 64, 0)).toEqual({
        block: "minecraft:oak_log",
        states: { pillar_axis: "x" },
      });
      expect(world.getBlockDirect(3, 64, 0)).toEqual({
        block: "minecraft:oak_stairs",
        states: { weirdo_direction: 2, upside_down_bit: true },
      });
    });
  }

  test("legacy fallback handles failure policies and benign zero fills", async () => {
    const { bridge } = fixture(false);
    let calls = 0;
    bridge.enqueueTask = async (task): Promise<TaskResult> => {
      calls++;
      return { id: task.id, statusCode: -1, statusMessage: "Block not loaded" };
    };
    expect(await bridge.world.writeBlocks(operations)).toEqual([
      { success: false, error: "Block not loaded" },
    ]);
    expect(calls).toBe(1);
    await bridge.world.writeBlocks(operations, { stopOnError: false });
    expect(calls).toBe(3);
    bridge.enqueueTask = async (task) => ({
      id: task.id,
      statusCode: -1,
      statusMessage: "0 blocks filled",
    });
    expect(await bridge.world.writeBlocks(operations)).toEqual([
      { success: true, placed: 0 },
      { success: true, placed: 0 },
    ]);
  });

  test("capable pack failure does not fall back and replay writes", async () => {
    const { bridge } = fixture(true);
    let calls = 0;
    bridge.enqueueTask = async (task) => {
      calls++;
      return { id: task.id, statusCode: -1, statusMessage: "Invalid batch" };
    };
    await expect(bridge.world.writeBlocks(operations)).rejects.toThrow(
      "Invalid batch"
    );
    expect(calls).toBe(1);
    bridge.enqueueTask = async () => {
      calls++;
      throw new Error("Timed out");
    };
    await expect(bridge.world.writeBlocks(operations)).rejects.toThrow(
      "Timed out"
    );
    expect(calls).toBe(2);
  });

  test("legacy transport failure retains independently acknowledged writes", async () => {
    const { bridge } = fixture(false);
    let calls = 0;
    bridge.enqueueTask = async (task) => {
      calls++;
      if (calls === 2) throw new Error("Timed out after dispatch");
      return {
        id: task.id,
        statusCode: 0,
        statusMessage: "ok",
        data: { placed: 1 },
      };
    };
    const receipts: Array<{ index: number; receipt: BlockWriteReceipt }> = [];
    const pending = writeBlockBatches(
      bridge.world as unknown as World,
      [...operations, operations[0]!],
      (receipt, index) => receipts.push({ index, receipt })
    );
    await expect(pending).rejects.toBeInstanceOf(UncertainBlockWriteError);
    expect(calls).toBe(2);
    expect(receipts).toEqual([
      { index: 0, receipt: { success: true, placed: 1 } },
    ]);
  });

  test("rejects oversized batches and does not dispatch empty batches", async () => {
    const { bridge, sent } = fixture(true);
    expect(await bridge.world.writeBlocks([])).toEqual([]);
    await expect(
      bridge.world.writeBlocks(Array.from({ length: 65 }, () => operations[0]!))
    ).rejects.toThrow("64");
    expect(sent).toHaveLength(0);
  });
});
