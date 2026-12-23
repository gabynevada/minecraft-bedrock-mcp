import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect } from "bun:test";
import { agentContext } from "../src/agent/context.js";
import { PackBridge, type Task } from "../src/transport/pack-bridge.js";
import { readExportVolume } from "../src/scan/shared-export.js";
import { readPackedVolume } from "../src/scan/reader.js";
import { readAdmissionSnapshot } from "../src/utils/bounded-reads.js";
import type { World } from "../src/types/minecraft.js";

const bounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } };
function read(
  world: World,
  principal = "one",
  signal?: AbortSignal,
  role: "admin" | "agent" = "admin"
) {
  return agentContext.run(
    {
      controllerKey: crypto.randomUUID(),
      agentId: "",
      initialized: true,
      closed: false,
      access: { principal, role },
      signal,
    },
    () => readExportVolume(world, bounds)
  );
}
const slice = {
  offset: 0,
  count: 2,
  indices: [0, 0],
  palette: [{ block: "minecraft:stone", states: {} }],
};
test("only queued exports in the same authenticated scope share a read, with independent cancellation", async () => {
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const world = {
    readEpoch: 1,
    supportsRegionReads: true,
    blockQueryOp: async () => {
      calls++;
      await gate.promise;
      return { statusCode: 0, statusMessage: "", data: slice };
    },
  } as unknown as World;
  const first = new AbortController(),
    second = new AbortController();
  const a = read(world, "one", first.signal),
    b = read(world, "one", second.signal),
    c = read(world);
  const other = read(world, "two"),
    agent = read(world, "one", undefined, "agent");
  const verification = readPackedVolume(world, bounds);
  first.abort(new Error("caller gone"));
  await expect(a).rejects.toThrow("caller gone");
  await Bun.sleep(0);
  expect(calls).toBe(4);
  gate.resolve();
  const [left, right] = await Promise.all([b, c, other, agent, verification]);
  expect(left.indices).toBe(right.indices);
  expect(left.coverage).not.toBe(right.coverage);
  expect(left.bounds).not.toBe(right.bounds);
  await read(world);
  expect(calls).toBe(5);
});
test("the last cancellation drains a shared scan and releases its reservations", async () => {
  const gate = Promise.withResolvers<void>(),
    started = Promise.withResolvers<void>();
  let shared: AbortSignal | undefined;
  const world = {
    readEpoch: 0,
    supportsRegionReads: true,
    blockQueryOp: async () => {
      shared = agentContext.getStore()?.signal;
      started.resolve();
      await gate.promise;
      return { statusCode: 0, statusMessage: "", data: slice };
    },
  } as unknown as World;
  const a = new AbortController(),
    b = new AbortController();
  const one = read(world, "one", a.signal),
    two = read(world, "one", b.signal);
  await started.promise;
  a.abort(new Error("one"));
  await expect(one).rejects.toThrow("one");
  expect(shared?.aborted).toBe(false);
  b.abort(new Error("two"));
  expect(shared?.aborted).toBe(true);
  expect(readAdmissionSnapshot(world).smallScans.inUse).toBe(2);
  gate.resolve();
  await expect(two).rejects.toThrow("two");
  expect(readAdmissionSnapshot(world).smallScans.inUse).toBe(0);
  expect(readAdmissionSnapshot(world).permits.inUse).toBe(0);
});

test("long polls wake on enqueue, respect mutation and dispatch boundaries and cannot survive a generation change", async () => {
  const bridge = new PackBridge(0, undefined, undefined, "127.0.0.1");
  bridge.start();
  const { httpServer } = bridge as unknown as { httpServer: Server };
  if (!httpServer.listening) await once(httpServer, "listening");
  const { port } = httpServer.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/api/`;
  const post = async (path: string, body: unknown) => {
    const res = await fetch(url + path, {
      method: "POST",
      body: JSON.stringify(body),
    });
    expect(res.ok).toBe(true);
    return res.json() as Promise<{ agentEventToken: string }>;
  };
  const hello = (agentGeneration: string) =>
    post("hello", {
      agentGeneration,
      capabilities: { regionReads: true, simulatedPlayer: true },
    });
  const poll = async (token?: string) => {
    const res = await fetch(url + "poll", {
      headers: token ? { "X-MCP-Poll": token } : {},
    });
    return res.json() as Promise<{ tasks: Task[]; connected: boolean }>;
  };
  try {
    const token = (await hello("a")).agentEventToken;
    expect((await poll()).tasks).toEqual([]);
    let delivered = false;
    const waiting = poll(token).then((result) => {
      delivered = true;
      return result;
    });
    await Bun.sleep(40);
    expect(delivered).toBe(false);
    const awake = bridge.runCommand("time query day");
    const delivery = await waiting;
    expect(delivery.tasks).toHaveLength(1);
    await post("results", [
      { id: delivery.tasks[0]!.id, statusCode: 0, statusMessage: "" },
    ]);
    await awake;
    const a = read(bridge.world),
      b = read(bridge.world);
    await Bun.sleep(0);
    const command = bridge.runCommand("time set day");
    const c = read(bridge.world);
    await Bun.sleep(0);
    const { tasks } = await poll(token);
    // The first two requests share one task. A queued command separates C.
    expect(tasks.map((t) => t.type)).toEqual([
      "blockQueryOp",
      "cmd",
      "blockQueryOp",
    ]);
    const d = read(bridge.world);
    await Bun.sleep(0);
    const next = await poll();
    expect(next.tasks).toHaveLength(1);
    await post(
      "results",
      [...tasks, ...next.tasks].map(({ id }) => ({
        id,
        statusCode: 0,
        statusMessage: "",
        data: slice,
      }))
    );
    const [one, two, three, four] = await Promise.all([a, b, c, d, command]);
    expect(one.indices).toBe(two.indices);
    expect(one.indices).not.toBe(three.indices);
    expect(three.indices).not.toBe(four.indices);
    const expired = poll(token);
    await Bun.sleep(30);
    const fresh = (await hello("b")).agentEventToken;
    expect(await expired).toMatchObject({ connected: false, tasks: [] });
    expect(await poll(token)).toMatchObject({ connected: false, tasks: [] });
    expect(await poll(fresh)).toMatchObject({ connected: true, tasks: [] });
  } finally {
    bridge.stop();
  }
});
