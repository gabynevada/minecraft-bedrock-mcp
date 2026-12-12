import { expect, test } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import { PackBridge } from "../src/transport/pack-bridge.js";
import type { PackOpResult, World } from "../src/types/minecraft.js";
import { UncertainBlockWriteError } from "../src/utils/integration/write-errors.js";
import {
  isAreaTracked,
  removeTrackedTickingAreas,
  withLoadedRegion,
} from "../src/utils/integration/ensure-loaded.js";

const region = { minX: 0, minY: 64, minZ: 0, maxX: 31, maxY: 80, maxZ: 31 };

function fixture(probe?: () => Promise<PackOpResult>) {
  const calls: string[] = [];
  const world = {
    runCommand: async (command: string) => {
      calls.push(command);
      return { statusCode: 0, statusMessage: "" };
    },
    ...(probe
      ? {
          blockQueryOp: async (args: unknown) => {
            expect(args).toEqual({
              op: "loaded",
              from: { x: 0, y: 64, z: 0 },
              to: { x: 31, y: 80, z: 31 },
            });
            calls.push("probe");
            return probe();
          },
        }
      : {}),
  } as unknown as World;
  return { calls, world };
}

function withSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return agentContext.run(
    {
      controllerKey: "readiness",
      agentId: "readiness",
      initialized: true,
      closed: false,
      signal,
    },
    fn
  );
}

test("confirmed readiness skips the settle delay and keeps lease until writes finish", async () => {
  const { calls, world } = fixture(async () => ({
    statusCode: 0,
    statusMessage: "",
    data: { loaded: true, checked: 12 },
  }));
  const result = await withLoadedRegion(
    world,
    region,
    async ({ chunkLoaded }) => {
      expect(chunkLoaded).toBe(true);
      expect(calls).toHaveLength(2);
      const name = calls[0]!.split(" ").pop()!;
      expect(isAreaTracked(world, name)).toBe(true);
      calls.push("write");
      return "done";
    },
    60_000
  );
  expect(result).toBe("done");
  expect(calls[1]).toBe("probe");
  expect(calls[2]).toBe("write");
  expect(calls[3]).toStartWith("tickingarea remove ");
  expect(isAreaTracked(world, calls[3]!.split(" ").pop()!)).toBe(false);
}, 1000);

test("missing, failed, and unknown readiness retain fallback settling", async () => {
  const probes: Array<(() => Promise<PackOpResult>) | undefined> = [
    undefined,
    async () => ({
      statusCode: -1,
      statusMessage: "unsupported",
      data: { loaded: true },
    }),
    async () => ({ statusCode: 0, statusMessage: "", data: { loaded: false } }),
    async () => ({
      statusCode: 0,
      statusMessage: "",
      data: { loaded: "true" },
    }),
    async () => {
      throw new Error("unsupported");
    },
  ];
  for (const probe of probes) {
    const { world } = fixture(probe);
    const started = Date.now();
    let writtenAt = 0;
    await withLoadedRegion(
      world,
      region,
      async () => {
        writtenAt = Date.now();
      },
      25
    );
    // Probe time counts toward settling, including a descheduled microtask.
    // Do not assume that fewer than 25 ms pass before the probe resolves.
    expect(writtenAt - started).toBeGreaterThanOrEqual(24);
  }
});

test("a refused lease does not probe or settle and reports chunkLoaded false", async () => {
  const { calls, world } = fixture(async () => {
    throw new Error("must not probe");
  });
  world.runCommand = async (command) => {
    calls.push(command);
    return { statusCode: -1, statusMessage: "limit" };
  };
  await withLoadedRegion(
    world,
    region,
    async ({ chunkLoaded }) => {
      expect(chunkLoaded).toBe(false);
    },
    60_000
  );
  expect(calls).toHaveLength(1);
}, 1000);

test("partial writes still retry after confirmed readiness", async () => {
  const { world } = fixture(async () => ({
    statusCode: 0,
    statusMessage: "",
    data: { loaded: true },
  }));
  let writes = 0;
  expect(
    await withLoadedRegion(
      world,
      region,
      async () => ++writes,
      60_000,
      (n) => n === 2
    )
  ).toBe(2);
  expect(writes).toBe(2);
}, 2000);

test("cancellation during settling removes the lease without starting writes", async () => {
  const controller = new AbortController();
  const { calls, world } = fixture(async () => {
    setTimeout(() => controller.abort(new Error("cancelled")), 5);
    return { statusCode: 0, statusMessage: "", data: { loaded: false } };
  });
  let writes = 0;
  await expect(
    withSignal(controller.signal, () =>
      withLoadedRegion(
        world,
        region,
        async () => {
          writes++;
        },
        60_000
      )
    )
  ).rejects.toThrow("cancelled");
  expect(writes).toBe(0);
  expect(calls[calls.length - 1]).toStartWith("tickingarea remove ");
}, 1000);

test("cancellation drains a pending lease add, then removes it outside the cancelled context", async () => {
  const controller = new AbortController();
  let acknowledge!: () => void;
  let removed = false;
  let writes = 0;
  const world = {
    runCommand: async (command: string) => {
      expect(agentContext.getStore()?.signal).toBeUndefined();
      if (command.startsWith("tickingarea add")) {
        await new Promise<void>((resolve) => {
          acknowledge = resolve;
        });
      } else {
        removed = true;
      }
      return { statusCode: 0, statusMessage: "" };
    },
  } as unknown as World;
  const pending = withSignal(controller.signal, () =>
    withLoadedRegion(
      world,
      region,
      async () => {
        writes++;
      },
      0
    )
  );
  controller.abort(new Error("cancelled"));
  expect(removed).toBe(false);
  acknowledge();
  await expect(pending).rejects.toThrow("cancelled");
  expect(removed).toBe(true);
  expect(writes).toBe(0);
});

test("an aborted write is not retried even when it returns a partial result", async () => {
  const controller = new AbortController();
  const { world, calls } = fixture();
  let writes = 0;
  await expect(
    withSignal(controller.signal, () =>
      withLoadedRegion(
        world,
        region,
        async () => {
          writes++;
          controller.abort(new Error("cancelled"));
          return 0;
        },
        0,
        () => false
      )
    )
  ).rejects.toThrow("cancelled");
  expect(writes).toBe(1);
  expect(calls[calls.length - 1]).toStartWith("tickingarea remove ");
});

test("already-cancelled requests do not create a lease", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  const { world, calls } = fixture();
  await expect(
    withSignal(controller.signal, () =>
      withLoadedRegion(world, region, async () => {}, 0)
    )
  ).rejects.toThrow("cancelled");
  expect(calls).toEqual([]);
});

test("uncertain write outcomes release the lease without replaying mutations", async () => {
  const { world, calls } = fixture();
  let writes = 0;
  await expect(
    withLoadedRegion(
      world,
      region,
      async () => {
        writes++;
        throw new UncertainBlockWriteError("Timed out after dispatch");
      },
      0
    )
  ).rejects.toThrow("Timed out after dispatch");
  expect(writes).toBe(1);
  expect(calls[calls.length - 1]).toStartWith("tickingarea remove ");
});

test("readiness adapter does not send unsupported queries to legacy packs", async () => {
  const bridge = new PackBridge(0);
  let dispatched = 0;
  bridge.enqueueTask = async (task) => {
    dispatched++;
    expect(task).toMatchObject({ type: "blockQueryOp", op: "loaded" });
    return {
      id: task.id,
      statusCode: 0,
      statusMessage: "",
      data: { loaded: true },
    };
  };
  const query = {
    op: "loaded" as const,
    from: { x: 0, y: 64, z: 0 },
    to: { x: 0, y: 64, z: 0 },
  };
  expect((await bridge.world.blockQueryOp(query)).statusCode).toBeLessThan(0);
  expect(dispatched).toBe(0);
});

test("an unacknowledged lease add is cleaned up without claiming loaded chunks", async () => {
  const calls: string[] = [];
  const world = {
    runCommand: async (command: string) => {
      calls.push(command);
      if (command.startsWith("tickingarea add")) {
        throw new Error("Timed out after dispatch");
      }
      return { statusCode: 0, statusMessage: "" };
    },
  } as unknown as World;
  await withLoadedRegion(
    world,
    region,
    async ({ chunkLoaded }) => {
      expect(chunkLoaded).toBe(false);
    },
    0
  );
  expect(calls).toHaveLength(2);
  const name = calls[0]!.split(" ").pop()!;
  expect(calls[1]).toBe(`tickingarea remove ${name}`);
  expect(isAreaTracked(world, name)).toBe(false);
});

test("failed lease removals stay scoped to their world until cleanup succeeds", async () => {
  const calls: string[] = [];
  const world = {
    runCommand: async (command: string) => {
      calls.push(command);
      return { statusCode: calls.length === 2 ? -1 : 0, statusMessage: "" };
    },
  } as unknown as World;
  await withLoadedRegion(world, region, async () => {}, 0);
  const name = calls[0]!.split(" ").pop()!;
  expect(isAreaTracked(world, name)).toBe(true);
  const other = fixture();
  await removeTrackedTickingAreas(other.world);
  expect(other.calls).toEqual([]);
  await removeTrackedTickingAreas(world);
  expect(calls[2]).toBe(calls[1]!);
  expect(isAreaTracked(world, name)).toBe(false);
});
