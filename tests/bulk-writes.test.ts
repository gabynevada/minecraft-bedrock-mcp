import { describe, expect, test } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import type { World } from "../src/types/minecraft.js";
import type {
  BlockWriteOperation,
  BlockWriteReceipt,
} from "../src/types/block-writes.js";
import { writeBlockBatches } from "../src/utils/integration/bulk-writes.js";
import { executeBuildWithOptimization } from "../src/utils/integration/build-executor.js";

function operation(index: number, volume = 1): BlockWriteOperation {
  return {
    from: { x: index * 2, y: index * 2, z: index * 2 },
    to: { x: index * 2 + volume - 1, y: index * 2, z: index * 2 },
    blockId: "minecraft:stone",
  };
}

function worldWith(
  writes: Pick<World, "writeBlocks" | "supportsSmallWriteBatches">
): World {
  return {
    runCommand: async () => ({ statusCode: -1, statusMessage: "No lease" }),
    ...writes,
  } as unknown as World;
}

describe("ordered bulk writes", () => {
  test("bounds batches by operations and requested volume without reordering", async () => {
    const operations = Array.from({ length: 130 }, (_, i) => operation(i));
    operations.push(operation(130, 32768), operation(131, 20000));
    const sent: BlockWriteOperation[][] = [];
    const results: number[] = [];
    let inFlight = 0;
    const world = worldWith({
      writeBlocks: async (batch) => {
        expect(inFlight++).toBe(0);
        await Promise.resolve();
        sent.push(batch);
        inFlight--;
        return batch.map(() => ({ success: true, placed: 1 }));
      },
    });
    await writeBlockBatches(world, operations, (_receipt, index) => {
      results.push(index);
    });
    expect(sent.map((batch) => batch.length)).toEqual([64, 64, 2, 1, 1]);
    expect(sent.flat()).toEqual(operations);
    expect(results).toEqual(operations.map((_, index) => index));
  });

  test("a failed prefix stops later batches; continue policy keeps all receipts", async () => {
    const operations = Array.from({ length: 65 }, (_, i) => operation(i));
    const received: BlockWriteReceipt[] = [];
    let calls = 0;
    const world = worldWith({
      writeBlocks: async (_batch, options) => {
        calls++;
        expect(options?.stopOnError).toBe(true);
        return [
          { success: true, placed: 1 },
          { success: false, error: "outside world" },
        ];
      },
    });
    await writeBlockBatches(world, operations, (receipt) =>
      received.push(receipt)
    );
    expect(calls).toBe(1);
    expect(received).toHaveLength(2);

    world.writeBlocks = async (batch, options) => {
      expect(options?.stopOnError).toBe(false);
      return batch.map((_, index) => ({ success: index !== 0, placed: 1 }));
    };
    const continued: number[] = [];
    await writeBlockBatches(
      world,
      operations,
      (_receipt, index) => continued.push(index),
      false
    );
    expect(continued).toHaveLength(65);
  });

  test("legacy adapters preserve states, zero-fill no-ops, counts, and failure order", async () => {
    const operations = [
      operation(0),
      operation(1, 2),
      operation(2),
      operation(3),
    ];
    operations[0]!.states = { pillar_axis: "x" };
    const calls: string[] = [];
    const world = {
      setBlock: async (from, _block, options) => {
        calls.push(`set ${from.x}`);
        if (from.x === 0) expect(options?.states).toEqual({ pillar_axis: "x" });
        if (from.x === 4) throw new Error("not loaded");
      },
      fillBlocks: async () => {
        calls.push("fill");
        throw new Error("0 blocks filled");
      },
    } satisfies Partial<World> as unknown as World;
    const receipts: BlockWriteReceipt[] = [];
    await writeBlockBatches(world, operations, (receipt) =>
      receipts.push(receipt)
    );
    expect(calls).toEqual(["set 0", "fill", "set 4"]);
    expect(receipts).toEqual([
      { success: true, placed: 1 },
      { success: true, placed: 0 },
      { success: false, error: "not loaded" },
    ]);
  });

  test.each([64, 256])("cancellation drains %i writes", async (limit) => {
    const abort = new AbortController();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let calls = 0;
    let settled = false;
    const receipts: BlockWriteReceipt[] = [];
    const world = worldWith({
      supportsSmallWriteBatches: limit > 64,
      writeBlocks: async (batch) => {
        calls++;
        expect(agentContext.getStore()?.signal).toBeUndefined();
        started.resolve();
        await gate.promise;
        return batch.map(() => ({ success: true, placed: 1 }));
      },
    });
    const pending = agentContext.run(
      {
        controllerKey: "test",
        agentId: "test",
        initialized: true,
        closed: false,
        signal: abort.signal,
      },
      () =>
        writeBlockBatches(
          world,
          Array.from({ length: limit + 1 }, (_, i) => operation(i)),
          (receipt) => receipts.push(receipt)
        ).finally(() => {
          settled = true;
        })
    );
    await started.promise;
    abort.abort(new Error("cancelled"));
    await Promise.resolve();
    expect(settled).toBe(false);
    gate.resolve();
    await expect(pending).rejects.toThrow("cancelled");
    expect(calls).toBe(1);
    expect(receipts).toHaveLength(limit);
  });

  test("does not replay an ambiguous transport failure or trust incomplete receipts", async () => {
    let calls = 0;
    const world = worldWith({
      writeBlocks: async () => {
        calls++;
        throw new Error("bridge disconnected");
      },
    });
    await expect(
      writeBlockBatches(world, [operation(0), operation(1)], () => {})
    ).rejects.toThrow("bridge disconnected");
    expect(calls).toBe(1);
    world.writeBlocks = async () => [{ success: true, placed: 1 }];
    await expect(
      writeBlockBatches(world, [operation(0), operation(1)], () => {})
    ).rejects.toThrow("Incomplete or out-of-order");
  });
});

describe("builds using bulk writes", () => {
  test("an unacknowledged batch preserves prior counts and is not replayed under a lease", async () => {
    let calls = 0;
    const commands: string[] = [];
    const world = worldWith({
      writeBlocks: async (batch) => {
        calls++;
        if (calls === 2) throw new Error("Timed out after dispatch");
        return batch.map(() => ({ success: true, placed: 1 }));
      },
    });
    world.runCommand = async (command) => {
      commands.push(command);
      return { statusCode: 0, statusMessage: "ok" };
    };
    world.blockQueryOp = async () => ({
      statusCode: 0,
      statusMessage: "ok",
      data: { loaded: true },
    });
    const result = await executeBuildWithOptimization(
      world,
      Array.from({ length: 65 }, (_, i) => operation(i).from),
      "stone"
    );
    expect(calls).toBe(2);
    expect(commands).toHaveLength(2);
    expect(commands[1]).toStartWith("tickingarea remove");
    expect(result.success).toBe(false);
    expect(result.data).toMatchObject({
      blocksPlaced: 64,
      fillOperationsCompleted: 64,
      placementUncertain: true,
    });
    expect(result.message).toContain("additional blocks may have been placed");
  });

  test("sparse placements use one batch and report confirmed failure counts", async () => {
    const positions = Array.from({ length: 16 }, (_, i) => operation(i).from);
    let calls = 0;
    const world = worldWith({
      writeBlocks: async (batch) => {
        calls++;
        expect(batch).toHaveLength(16);
        return [
          { success: true, placed: 1 },
          { success: true, placed: 1 },
          { success: false, error: "invalid location" },
        ];
      },
    });
    const result = await executeBuildWithOptimization(
      world,
      positions,
      "stone"
    );
    expect(calls).toBe(1);
    expect(result.success).toBe(false);
    expect(result.data).toMatchObject({
      blocksPlaced: 2,
      blocksMissing: 14,
      fillOperationsCompleted: 2,
    });
  });

  test("short native counts remain partial and omitted legacy counts stay estimated", async () => {
    const positions = [0, 1, 2, 3].map((x) => ({ x, y: 0, z: 0 }));
    const world = worldWith({
      writeBlocks: async () => [{ success: true, placed: 2 }],
    });
    expect(
      (await executeBuildWithOptimization(world, positions, "stone")).data
    ).toMatchObject({
      blocksPlaced: 2,
      fullyPlaced: false,
      countEstimated: false,
    });
    world.writeBlocks = async () => [{ success: true }];
    expect(
      (await executeBuildWithOptimization(world, positions, "stone")).data
    ).toMatchObject({
      blocksPlaced: 4,
      fullyPlaced: true,
      countEstimated: true,
    });
  });
});
