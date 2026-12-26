import { expect, test } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import { readAdmissionSnapshot } from "../src/utils/bounded-reads.js";
import { readVolume } from "../src/scan/reader.js";
import type {
  BlockQueryOpArgs,
  PackOpResult,
  World,
} from "../src/types/minecraft.js";
import {
  isAreaTracked,
  waitForRegionReady,
} from "../src/utils/integration/ensure-loaded.js";

const bounds = { min: { x: 0, y: 64, z: 0 }, max: { x: 1, y: 64, z: 0 } };
const ok = (data: unknown = {}): PackOpResult => ({
  statusCode: 0,
  statusMessage: "",
  data,
});
function context<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return agentContext.run(
    {
      controllerKey: "scan-ready",
      agentId: "scan-ready",
      initialized: true,
      closed: false,
      signal,
    },
    run
  );
}

test("scan recovery probes readiness and reads only missing cells without settling", async () => {
  const reads: BlockQueryOpArgs[] = [];
  const commands: string[] = [];
  let scans = 0;
  const world = {
    blockQueryOp: async (args: BlockQueryOpArgs) => {
      reads.push(args);
      if (args.op === "loaded") return ok({ loaded: true });
      scans++;
      return ok({
        blocks: args
          .locations!.filter((p) => scans > 1 || p.x === 0)
          .map((p) => ({
            ...p,
            block: "minecraft:air",
            states: {},
            loaded: true,
          })),
      });
    },
    runCommand: async (command: string) => {
      commands.push(command);
      return ok();
    },
  } as unknown as World;
  const result = await readVolume(world, bounds);
  expect(result.coverage.complete).toBe(true);
  expect(reads.map((r) => r.op)).toEqual(["scan", "loaded", "scan"]);
  expect(reads[1]).toEqual({ op: "loaded", from: bounds.min, to: bounds.max });
  expect(reads[2]!.locations).toEqual([bounds.max]);
  expect(commands).toHaveLength(2);
  expect(isAreaTracked(world, commands[1]!.split(" ").pop()!)).toBe(false);
}, 600);

test("readiness never treats false, malformed, rejected, or failed probes as loaded", async () => {
  const probes: Array<() => Promise<PackOpResult>> = [
    async () => ok({ loaded: false }),
    async () => ok({ loaded: "true" }),
    async () => ok({}),
    async () => ({
      statusCode: -1,
      statusMessage: "unsupported",
      data: { loaded: true },
    }),
    async () => {
      throw new Error("unsupported");
    },
  ];
  for (const probe of probes) {
    const started = Date.now();
    const world = { blockQueryOp: probe } as unknown as World;
    await waitForRegionReady(world, bounds.min, bounds.max, 25);
    expect(Date.now() - started).toBeGreaterThanOrEqual(24);
  }
});

test("scan cancellation drains lease acquisition before removing outside the aborted context", async () => {
  const controller = new AbortController();
  let acknowledge!: () => void;
  let started!: () => void;
  const acquiring = new Promise<void>((resolve) => {
    started = resolve;
  });
  const commands: string[] = [];
  let reads = 0;
  const world = {
    blockQueryOp: async () => {
      reads++;
      return ok({ blocks: [] });
    },
    runCommand: async (command: string) => {
      expect(agentContext.getStore()?.signal).toBeUndefined();
      commands.push(command);
      if (command.startsWith("tickingarea add")) {
        started();
        await new Promise<void>((resolve) => {
          acknowledge = resolve;
        });
      }
      return ok();
    },
  } as unknown as World;
  const pending = context(controller.signal, () => readVolume(world, bounds));
  await acquiring;
  controller.abort(new Error("cancelled"));
  expect(commands).toHaveLength(1);
  acknowledge();
  await expect(pending).rejects.toThrow("cancelled");
  expect(reads).toBe(1);
  expect(commands).toHaveLength(2);
  expect(commands[1]).toStartWith("tickingarea remove ");
  expect(isAreaTracked(world, commands[1]!.split(" ").pop()!)).toBe(false);
});

test("an unacknowledged read lease add is cleaned up by its unique owned name", async () => {
  const commands: string[] = [];
  const world = {
    blockQueryOp: async () => ok({ blocks: [] }),
    runCommand: async (command: string) => {
      commands.push(command);
      if (command.startsWith("tickingarea add"))
        throw new Error("lost acknowledgement");
      return ok();
    },
  } as unknown as World;
  const result = await readVolume(world, bounds);
  expect(result.coverage.complete).toBe(false);
  expect(commands).toHaveLength(2);
  expect(commands[1]).toBe(
    `tickingarea remove ${commands[0]!.split(" ").pop()}`
  );
  expect(isAreaTracked(world, commands[1]!.split(" ").pop()!)).toBe(false);
});

test("large scans reserve cells before dispatch, isolate small reads and hold capacity through cleanup", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let removing = 0;
  let cleanupStarted!: () => void;
  const removingFour = new Promise<void>((resolve) => {
    cleanupStarted = resolve;
  });
  const world = {
    supportsRegionReads: true,
    blockQueryOp: async (args: BlockQueryOpArgs) => {
      if (args.op === "loaded") return ok({ loaded: true });
      if (args.op === "scan") return ok({ blocks: [] });
      const indices = Array<number>(args.count!).fill(0);
      if (args.offset === 0 && args.count === 2048) indices[0] = -1;
      return ok({
        offset: args.offset,
        count: args.count,
        palette: [{ block: "minecraft:stone", states: {} }],
        indices,
      });
    },
    runCommand: async (command: string) => {
      if (command.startsWith("tickingarea remove")) {
        if (++removing === 4) cleanupStarted();
        await blocked;
      }
      return ok();
    },
  } as unknown as World;
  const large = { min: bounds.min, max: { x: 31, y: 95, z: 31 } };
  const scans = Array.from({ length: 4 }, () => readVolume(world, large));
  await removingFour;
  const abort = new AbortController();
  const queued = context(abort.signal, () => readVolume(world, large));
  try {
    expect(readAdmissionSnapshot(world).largeScans).toMatchObject({
      capacity: 131072,
      inUse: 131072,
      waiting: 1,
      waitMs: { count: 4 },
    });
    expect((await readVolume(world, bounds)).coverage.complete).toBe(true);
    abort.abort(new Error("cancel queued scan"));
    await expect(queued).rejects.toThrow("cancel queued scan");
    expect(readAdmissionSnapshot(world).largeScans).toMatchObject({
      waiting: 0,
      cancelled: 1,
      waitMs: { count: 4 },
    });
  } finally {
    release();
    await Promise.all(scans);
  }
  expect(removing).toBe(4);
  expect(readAdmissionSnapshot(world).largeScans.inUse).toBe(0);
});

test("cancelling compact slices drops queued permits and drains started reads before freeing cells", async () => {
  const abort = new AbortController();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let started = 0;
  let bothStarted!: () => void;
  const active = new Promise<void>((resolve) => {
    bothStarted = resolve;
  });
  const world = {
    supportsRegionReads: true,
    gentleReads: true,
    blockQueryOp: async () => {
      if (++started === 2) bothStarted();
      await pending;
      return ok();
    },
  } as unknown as World;
  const run = context(abort.signal, () =>
    readVolume(world, {
      min: bounds.min,
      max: { x: 31, y: 95, z: 31 },
    })
  );
  await active;
  expect(readAdmissionSnapshot(world).permits).toMatchObject({
    inUse: 64,
    waiting: 14,
  });
  abort.abort(new Error("stop active scan"));
  expect(readAdmissionSnapshot(world)).toMatchObject({
    permits: { inUse: 64, waiting: 0, cancelled: 14 },
    largeScans: { inUse: 32768 },
  });
  finish();
  await expect(run).rejects.toThrow("stop active scan");
  expect(started).toBe(2);
  expect(readAdmissionSnapshot(world)).toMatchObject({
    permits: { inUse: 0, waiting: 0 },
    largeScans: { inUse: 0 },
  });
});
