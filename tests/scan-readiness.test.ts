import { expect, test } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import { readVolume } from "../src/scan/reader.js";
import type {
  BlockQueryOpArgs,
  PackOpResult,
  World,
} from "../src/types/minecraft.js";
import {
  activeTickingAreas,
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
  expect(activeTickingAreas.has(commands[1]!.split(" ").pop()!)).toBe(false);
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
  expect(activeTickingAreas.has(commands[1]!.split(" ").pop()!)).toBe(false);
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
  expect(activeTickingAreas.has(commands[1]!.split(" ").pop()!)).toBe(false);
});
