import { BlockQueryTool } from "../src/tools/core/block-query.js";
import { PACK_CAPABILITIES } from "../src/transport/task-protocol.js";
import {
  trackArea,
  isAreaTracked,
} from "../src/utils/integration/ensure-loaded.js";
/**
 * Integration tests for the PackBridge HTTP transport.
 *
 * These tests simulate exactly what behavior-pack/scripts/main.js does:
 * POST /api/hello → GET /api/poll → POST /api/results → POST /api/event
 *
 * A real behavior pack running in BDS would go through these same endpoints.
 * No Minecraft installation required.
 */

import {
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
  setSystemTime,
} from "bun:test";
import { readVolume } from "../src/scan/reader.js";
import { PackBridge } from "../src/transport/pack-bridge.js";
import { agentContext } from "../src/agent/context.js";
import type { PackPlayer, Task } from "../src/transport/pack-bridge.js";

// Use a port that won't collide with a running server
const TEST_PORT = 9923;
const BASE = `http://localhost:${TEST_PORT}`;

const FAKE_PLAYER: PackPlayer = {
  name: "Gaby",
  xuid: "xuid-gaby",
  isLocalPlayer: true,
  isValid: true,
  isLoaded: true,
  rawName: "Gaby",
  uniqueId: "uid-gaby",
  uuid: "uuid-gaby",
  deviceId: "dev-gaby",
};

// ─── Helpers (mirror what main.js does) ──────────────────────────────────────

async function packHello(extraPlayers: PackPlayer[] = []): Promise<Response> {
  return fetch(`${BASE}/api/hello`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      packVersion: "1.0.0",
      worldName: "Test World",
      localPlayer: FAKE_PLAYER,
      players: [FAKE_PLAYER, ...extraPlayers],
    }),
  });
}

async function packPoll(): Promise<{ tasks: Array<Record<string, unknown>> }> {
  const res = await fetch(`${BASE}/api/poll`);
  return res.json() as Promise<{ tasks: Array<Record<string, unknown>> }>;
}

async function packResults(
  results: Array<{
    id: string;
    statusCode: number;
    statusMessage: string;
    data?: unknown;
    executionMs?: number;
  }>
): Promise<Response> {
  return fetch(`${BASE}/api/results`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(results),
  });
}

async function packEvent(
  type: "playerJoin" | "playerLeave",
  playerName: string
): Promise<Response> {
  return fetch(`${BASE}/api/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type, playerName }),
  });
}

/** Tick: poll for any pending tasks and resolve them all with a simple success. */
async function resolvePendingTasks(
  overrides: Record<
    string,
    { statusCode: number; statusMessage: string; data?: unknown }
  > = {}
): Promise<Array<Record<string, unknown>>> {
  const { tasks } = await packPoll();
  if (tasks.length === 0) return [];
  const results = tasks.map((t) => {
    const id = t["id"] as string;
    const override = overrides[id];
    return override
      ? { id, ...override }
      : { id, statusCode: 0, statusMessage: "ok" };
  });
  await packResults(results);
  return tasks;
}

// ─── Setup ────────────────────────────────────────────────────────────────────

let bridge: PackBridge;

beforeAll(() => {
  bridge = new PackBridge(TEST_PORT, 5000, 30);
  bridge.start();
});

afterAll(() => {
  bridge.stop();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("PackBridge HTTP transport", () => {
  test("server starts and poll returns empty before hello", async () => {
    const { tasks } = await packPoll();
    expect(tasks).toEqual([]);
  });

  test("POST /api/hello registers pack and marks bridge connected", async () => {
    let connectFired = false;
    bridge.onConnect(() => {
      connectFired = true;
    });

    const res = await packHello();
    expect(res.status).toBe(200);
    expect(bridge.isConnected).toBe(true);
    expect(connectFired).toBe(true);
    expect(bridge.worldName).toBe("Test World");
    expect(bridge.localPlayerData?.name).toBe("Gaby");
    expect(bridge.playersData.some((p) => p.name === "Gaby")).toBe(true);
  });

  test("runCommand queues a task that the poll endpoint returns", async () => {
    // Queue command without awaiting (would block until pack responds)
    const cmdPromise = bridge.runCommand("time set day");

    // Small yield so the task is registered before we poll
    await new Promise((r) => setTimeout(r, 10));

    const { tasks } = await packPoll();
    expect(tasks.length).toBe(1);
    expect(tasks[0]?.["type"]).toBe("cmd");
    expect(tasks[0]?.["cmd"]).toBe("time set day");

    const taskId = tasks[0]?.["id"] as string;
    await packResults([
      { id: taskId, statusCode: 0, statusMessage: "Time set" },
    ]);

    const result = await cmdPromise;
    expect(result.statusCode).toBe(0);
    expect(result.statusMessage).toBe("Time set");
  });

  test("partial results release only completed tasks and status reports bounded metrics", async () => {
    const first = bridge.blockQueryOp({ op: "get", x: 0, y: 0, z: 0 });
    let secondFinished = false;
    const second = bridge
      .blockQueryOp({ op: "get", x: 1, y: 0, z: 0 })
      .then((result) => {
        secondFinished = true;
        return result;
      });
    const { tasks } = await packPoll();
    await packResults([
      {
        id: tasks[0]!["id"] as string,
        statusCode: 0,
        statusMessage: "ok",
        executionMs: 7,
      },
    ]);
    await first;
    expect(secondFinished).toBe(false);
    const status = (await (await fetch(`${BASE}/api/status`)).json()) as {
      pendingCount: number;
      pendingBytes: number;
      performance: {
        tasks: Record<
          string,
          { completed: number; executionMs: { mean: number } }
        >;
      };
    };
    expect(status.pendingCount).toBe(1);
    expect(status.pendingBytes).toBeGreaterThan(0);
    expect(status.performance.tasks["blockQueryOp.get"]?.completed).toBe(1);
    expect(status.performance.tasks["blockQueryOp.get"]?.executionMs.mean).toBe(
      7
    );
    await packResults([
      { id: tasks[1]!["id"] as string, statusCode: 0, statusMessage: "ok" },
    ]);
    await second;
    const empty = (await (await fetch(`${BASE}/api/status`)).json()) as {
      pendingCount: number;
      pendingBytes: number;
    };
    expect(empty.pendingCount).toBe(0);
    expect(empty.pendingBytes).toBe(0);
  });

  test("status exposes active scan cells and permit waits on the bridge world", async () => {
    const point = { x: 1, y: 64, z: 2 };
    const run = readVolume(bridge.world, { min: point, max: point });
    const { tasks } = await packPoll();
    expect(tasks).toHaveLength(1);
    const pending = await (await fetch(`${BASE}/api/status`)).json();
    expect(pending).toMatchObject({
      performance: {
        readAdmission: {
          smallScans: { inUse: 1, waiting: 0 },
          largeScans: { inUse: 0 },
          permits: { inUse: 1, waitMs: { count: 1 } },
        },
      },
    });
    await packResults([
      {
        id: tasks[0]!["id"] as string,
        statusCode: 0,
        statusMessage: "ok",
        data: { blocks: [{ ...point, block: "minecraft:air", states: {} }] },
      },
    ]);
    expect((await run).coverage.complete).toBe(true);
    const done = await (await fetch(`${BASE}/api/status`)).json();
    expect(done).toMatchObject({
      performance: {
        readAdmission: {
          smallScans: { inUse: 0 },
          permits: { inUse: 0 },
        },
      },
    });
  });

  test("failed command returns negative statusCode", async () => {
    const cmdPromise = bridge.runCommand("setblock 0 0 0 invalid_block");
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const taskId = tasks[0]?.["id"] as string;
    await packResults([
      { id: taskId, statusCode: -2, statusMessage: "Unknown block type" },
    ]);
    const result = await cmdPromise;
    expect(result.statusCode).toBe(-2);
  });

  test("duplicate task ids cannot leak pending byte accounting", async () => {
    const task = {
      type: "cmd" as const,
      id: "duplicate-test",
      cmd: "time query daytime",
    };
    const pending = bridge.enqueueTask(task);
    await expect(bridge.enqueueTask(task)).rejects.toThrow("DUPLICATE_TASK_ID");
    expect((await packPoll()).tasks).toHaveLength(1);
    await packResults([{ id: task.id, statusCode: 0, statusMessage: "ok" }]);
    await pending;
    const status = (await (await fetch(`${BASE}/api/status`)).json()) as {
      pendingBytes: number;
    };
    expect(status.pendingBytes).toBe(0);
  });

  test("bulk receipt failures count as failed tasks despite a delivered envelope", async () => {
    const pending = bridge.enqueueTask({
      type: "blockWriteBatchOp",
      id: "partial-metrics",
      operations: [
        {
          from: { x: 0, y: 0, z: 0 },
          to: { x: 0, y: 0, z: 0 },
          blockId: "stone",
        },
      ],
      stopOnError: true,
    });
    await packPoll();
    await packResults([
      {
        id: "partial-metrics",
        statusCode: 0,
        statusMessage: "ok",
        data: { receipts: [{ success: false, error: "unloaded" }] },
      },
    ]);
    await pending;
    const status = (await (await fetch(`${BASE}/api/status`)).json()) as {
      performance: {
        tasks: Record<string, { failed: number; completed: number }>;
      };
    };
    expect(status.performance.tasks["blockWriteBatchOp"]).toMatchObject({
      failed: 1,
      completed: 0,
    });
  });

  test("PackWorldAdapter.runCommand wraps result in statusCode/statusMessage", async () => {
    const cmdPromise = bridge.world.runCommand("say hello");
    await new Promise((r) => setTimeout(r, 10));
    await resolvePendingTasks();
    const result = await cmdPromise;
    expect(result).toHaveProperty("statusCode");
    expect(result).toHaveProperty("statusMessage");
  });

  test("PackWorldAdapter.sendMessage issues a tell/say command", async () => {
    const sendPromise = bridge.world.sendMessage("Hello, world!");
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const task = tasks.find((t) =>
      (t["cmd"] as string | undefined)?.startsWith("say ")
    );
    expect(task).toBeDefined();
    await packResults(
      tasks.map((t) => ({
        id: t["id"] as string,
        statusCode: 0,
        statusMessage: "",
      }))
    );
    await sendPromise;
  });

  test("PackWorldAdapter.sendMessage with target uses tell command", async () => {
    const sendPromise = bridge.world.sendMessage("Hi Kai!", "Kai");
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const task = tasks.find((t) =>
      (t["cmd"] as string | undefined)?.startsWith('tell "Kai" ')
    );
    expect(task).toBeDefined();
    await packResults(
      tasks.map((t) => ({
        id: t["id"] as string,
        statusCode: 0,
        statusMessage: "",
      }))
    );
    await sendPromise;
  });

  test("PackWorldAdapter.getPlayers returns players from state cache (no round-trip)", async () => {
    const players = await bridge.world.getPlayers();
    expect(players.length).toBeGreaterThan(0);
    expect(players[0]?.name).toBe("Gaby");
    // Poll should have nothing queued — getPlayers reads the cache
    const { tasks } = await packPoll();
    expect(tasks).toHaveLength(0);
  });

  test("PackWorldAdapter.setTimeOfDay issues correct command", async () => {
    const p = bridge.world.setTimeOfDay(6000);
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    expect((tasks[0]?.["cmd"] as string | undefined)?.trim()).toBe(
      "time set 6000"
    );
    await packResults(
      tasks.map((t) => ({
        id: t["id"] as string,
        statusCode: 0,
        statusMessage: "",
      }))
    );
    await p;
  });

  test("PackWorldAdapter.getDay returns day from a worldOp getTime task", async () => {
    const p = bridge.world.getDay();
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const task = tasks.find((t) => t["type"] === "worldOp");
    expect(task).toBeDefined();
    expect(task?.["op"]).toBe("getTime");
    // @minecraft/server runCommand() returns no text, so the day comes from
    // the scripting world clock, not parsed command output.
    await packResults([
      {
        id: task?.["id"] as string,
        statusCode: 0,
        statusMessage: "",
        data: { absoluteTime: 1006000, timeOfDay: 6000, day: 42 },
      },
    ]);
    expect(await p).toBe(42);
  });

  test("PackWorldAdapter.runCommand emulates `time query gametime`", async () => {
    const p = bridge.world.runCommand("time query gametime");
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const task = tasks.find((t) => t["type"] === "worldOp");
    expect(task?.["op"]).toBe("getTime");
    await packResults([
      {
        id: task?.["id"] as string,
        statusCode: 0,
        statusMessage: "",
        data: { absoluteTime: 1006000, timeOfDay: 6000, day: 41 },
      },
    ]);
    const r = await p;
    // Tools regex the statusMessage for digits; it must carry the gametime.
    expect(r["statusCode"]).toBe(0);
    expect(r["statusMessage"]).toBe("1006000");
  });

  test("PackWorldAdapter.getTopSolidBlock enqueues a dimQuery task", async () => {
    const p = bridge.world.getTopSolidBlock({ x: 100, z: 200 });
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const task = tasks.find((t) => t["type"] === "dimQuery");
    expect(task).toBeDefined();
    expect(task?.["query"]).toBe("getTopSolidBlock");
    expect(task?.["x"]).toBe(100);
    expect(task?.["z"]).toBe(200);

    await packResults([
      {
        id: task?.["id"] as string,
        statusCode: 0,
        statusMessage: "",
        data: {
          blockName: "minecraft:grass_block",
          location: { x: 100, y: 65, z: 200 },
        },
      },
    ]);
    const result = await p;
    expect(result.blockName).toBe("minecraft:grass_block");
    expect(result.location.y).toBe(65);
  });

  test("PackPlayerAdapter.getLocation enqueues a playerOp task", async () => {
    const localPlayer = bridge.world.localPlayer;
    expect(localPlayer).not.toBeNull();
    const p = localPlayer!.getLocation();
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const task = tasks.find(
      (t) => t["type"] === "playerOp" && t["op"] === "getLocation"
    );
    expect(task).toBeDefined();
    expect(task?.["playerName"]).toBe("Gaby");

    await packResults([
      {
        id: task?.["id"] as string,
        statusCode: 0,
        statusMessage: "",
        data: { x: -45.5, y: 64, z: -123.2 },
      },
    ]);
    const loc = await p;
    expect(loc.x).toBe(-45.5);
    expect(loc.y).toBe(64);
    expect(loc.z).toBe(-123.2);
  });

  test("PackPlayerAdapter.query returns yRot/xRot from pack", async () => {
    const localPlayer = bridge.world.localPlayer!;
    const p = localPlayer.query();
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const task = tasks.find(
      (t) => t["type"] === "playerOp" && t["op"] === "query"
    );
    await packResults([
      {
        id: task?.["id"] as string,
        statusCode: 0,
        statusMessage: "",
        data: { yRot: 90, xRot: -10 },
      },
    ]);
    const q = await p;
    expect(q.yRot).toBe(90);
    expect(q.xRot).toBe(-10);
    expect(q.dimension).toBeUndefined();
    expect(q.location).toBeUndefined();
  });

  test("PackPlayerAdapter.query forwards same-tick dimension and location", async () => {
    const localPlayer = bridge.world.localPlayer!;
    const pending = localPlayer.query();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const { tasks } = await packPoll();
    const task = tasks.find(
      (t) => t["type"] === "playerOp" && t["op"] === "query"
    );
    expect(task?.["playerName"]).toBe(FAKE_PLAYER.name);
    expect(tasks.some((t) => t["op"] === "getLocation")).toBe(false);
    const captured = {
      yRot: -45,
      xRot: 12,
      dimension: "minecraft:nether",
      location: { x: -123.5, y: 72.25, z: 4.75 },
    };
    await packResults([
      {
        id: task?.["id"] as string,
        statusCode: 0,
        statusMessage: "",
        data: captured,
      },
    ]);
    expect(await pending).toEqual(captured);
  });

  test("PackPlayerAdapter.teleport issues tp command", async () => {
    const localPlayer = bridge.world.localPlayer!;
    const p = localPlayer.teleport(10, 64, -5);
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const task = tasks.find((t) =>
      (t["cmd"] as string | undefined)?.startsWith('tp "Gaby" 10 64 -5')
    );
    expect(task).toBeDefined();
    await packResults(
      tasks.map((t) => ({
        id: t["id"] as string,
        statusCode: 0,
        statusMessage: "",
      }))
    );
    await p;
  });

  test("PackPlayerAdapter.teleport with rotation appends yRot xRot", async () => {
    const localPlayer = bridge.world.localPlayer!;
    const p = localPlayer.teleport(100, 70, 200, -90, 0);
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const task = tasks.find((t) =>
      (t["cmd"] as string | undefined)?.includes('tp "Gaby" 100 70 200 -90 0')
    );
    expect(task).toBeDefined();
    await packResults(
      tasks.map((t) => ({
        id: t["id"] as string,
        statusCode: 0,
        statusMessage: "",
      }))
    );
    await p;
  });

  test("PackPlayerAdapter.setRotation issues tp ~ ~ ~ command", async () => {
    const localPlayer = bridge.world.localPlayer!;
    const p = localPlayer.setRotation(180, 0);
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const task = tasks.find((t) =>
      (t["cmd"] as string | undefined)?.includes('tp "Gaby" ~ ~ ~ 180 0')
    );
    expect(task).toBeDefined();
    await packResults(
      tasks.map((t) => ({
        id: t["id"] as string,
        statusCode: 0,
        statusMessage: "",
      }))
    );
    await p;
  });

  test("PackPlayerAdapter.getInventory enqueues playerOp and returns items", async () => {
    const localPlayer = bridge.world.localPlayer!;
    const p = localPlayer.getInventory();
    await new Promise((r) => setTimeout(r, 10));
    const { tasks } = await packPoll();
    const task = tasks.find(
      (t) => t["type"] === "playerOp" && t["op"] === "getInventory"
    );
    expect(task).toBeDefined();
    expect(task?.["playerName"]).toBe("Gaby");

    const fakeInventory = [
      { slot: 0, typeId: "minecraft:diamond_sword", amount: 1 },
      { slot: 1, typeId: "minecraft:bread", amount: 16 },
    ];
    await packResults([
      {
        id: task?.["id"] as string,
        statusCode: 0,
        statusMessage: "",
        data: fakeInventory,
      },
    ]);
    const items = await p;
    expect(items).toHaveLength(2);
    expect(items[0]?.typeId).toBe("minecraft:diamond_sword");
    expect(items[1]?.slot).toBe(1);
  });

  test("POST /api/event playerJoin adds player to state cache", async () => {
    let joinedName = "";
    bridge.onPlayerJoin((n) => {
      joinedName = n;
    });

    await packEvent("playerJoin", "Kai");
    expect(bridge.playersData.some((p) => p.name === "Kai")).toBe(true);
    expect(joinedName).toBe("Kai");
  });

  test("POST /api/event playerLeave removes player from state cache", async () => {
    let leftName = "";
    bridge.onPlayerLeave((n) => {
      leftName = n;
    });

    await packEvent("playerLeave", "Kai");
    expect(bridge.playersData.some((p) => p.name === "Kai")).toBe(false);
    expect(leftName).toBe("Kai");
  });

  test("polls share bounded read work across controllers before the next mutation", async () => {
    const pending = ["a", "b"].flatMap((owner) =>
      agentContext.run(
        {
          controllerKey: owner,
          agentId: owner,
          initialized: true,
          closed: false,
        },
        () =>
          // Eighty points each, so that all eight fill one poll.
          Array.from({ length: 4 }, (_, i) =>
            bridge.enqueueTask({
              type: "blockQueryOp",
              id: `fair-${owner}-${i}`,
              op: "scan_region",
              from: { x: 0, y: 0, z: 0 },
              to: { x: 15, y: 15, z: 15 },
              count: 4096,
            })
          )
      )
    );
    const mutation = bridge.runCommand("time set day");
    const first = await resolvePendingTasks();
    expect(first.map((t) => t.id)).toEqual([
      "fair-a-0",
      "fair-b-0",
      "fair-a-1",
      "fair-b-1",
      "fair-a-2",
      "fair-b-2",
      "fair-a-3",
      "fair-b-3",
    ]);
    expect(first.every((t) => !("controllerKey" in t))).toBe(true);
    const second = await resolvePendingTasks();
    expect(second).toHaveLength(1);
    expect(second[0]!.type).toBe("cmd");
    await Promise.all([...pending, mutation]);
  });

  test("batch poll drains up to 20 tasks at once", async () => {
    // Queue 25 commands
    const promises = Array.from({ length: 25 }, (_, i) =>
      bridge.runCommand(`say cmd-${i}`)
    );
    await new Promise((r) => setTimeout(r, 20));

    // First poll gets 20
    const { tasks: batch1 } = await packPoll();
    expect(batch1.length).toBe(20);

    // Second poll gets the remaining 5
    const { tasks: batch2 } = await packPoll();
    expect(batch2.length).toBe(5);

    // Resolve all
    const allTasks = [...batch1, ...batch2];
    await packResults(
      allTasks.map((t) => ({
        id: t["id"] as string,
        statusCode: 0,
        statusMessage: "ok",
      }))
    );
    await Promise.all(promises);
  });

  test("command times out if no result is posted", async () => {
    const shortBridge = new PackBridge(TEST_PORT + 1, 100, 30);
    shortBridge.start();
    try {
      await fetch(`http://localhost:${TEST_PORT + 1}/api/hello`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          packVersion: "1.0.0",
          worldName: "Timeout World",
          localPlayer: null,
          players: [],
        }),
      });
      await expect(shortBridge.runCommand("time set day")).rejects.toThrow(
        /timed out/i
      );
      const poll = await fetch(`http://localhost:${TEST_PORT + 1}/api/poll`);
      expect(((await poll.json()) as { tasks: unknown[] }).tasks).toHaveLength(
        0
      );
    } finally {
      shortBridge.stop();
    }
  });

  test("spawn metadata is complete and respawn refreshes without a duplicate join", async () => {
    let joins = 0;
    bridge.onPlayerJoin(() => {
      joins++;
    });
    for (const [type, uniqueId] of [
      ["playerJoin", "spawn-id"],
      ["playerUpdate", "respawn-id"],
    ]) {
      const player = {
        ...FAKE_PLAYER,
        uniqueId,
        xuid: null,
        uuid: null,
        deviceId: null,
      };
      await fetch(`${BASE}/api/event`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, playerName: player.name, player }),
      });
      expect(bridge.world.localPlayer?.uniqueId).toBe(uniqueId);
      expect(bridge.world.localPlayer?.xuid).toBeNull();
      expect(
        bridge.playersData.find((p) => p.name === player.name)?.uniqueId
      ).toBe(uniqueId);
    }
    expect(joins).toBe(1);
    await packHello();
  });

  test("POST /api/disconnect marks bridge as disconnected", async () => {
    let disconnectFired = false;
    bridge.onDisconnect(() => {
      disconnectFired = true;
    });

    const res = await fetch(`${BASE}/api/disconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(bridge.isConnected).toBe(false);
    expect(disconnectFired).toBe(true);
  });

  test("enqueueTask rejects immediately when disconnected", async () => {
    expect(bridge.isConnected).toBe(false);
    await expect(bridge.runCommand("say hi")).rejects.toThrow(/not connected/i);
  });

  test("re-connect after disconnect works", async () => {
    const res = await packHello();
    expect(res.status).toBe(200);
    expect(bridge.isConnected).toBe(true);

    // Clean up any queued tasks
    await resolvePendingTasks();
  });
});

test("cancelled request removes undelivered pack tasks", async () => {
  const { agentContext } = await import("../src/agent/context.js");
  const bridge = new PackBridge(9991);
  bridge.start();
  try {
    await fetch("http://localhost:9991/api/hello", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packVersion: "test",
        worldName: "test",
        localPlayer: null,
        players: [],
      }),
    });
    const abort = new AbortController();
    const task = agentContext.run(
      {
        controllerKey: "cancel",
        agentId: "cancel",
        initialized: true,
        closed: false,
        signal: abort.signal,
      },
      () => bridge.runCommand("say must-not-run")
    );
    abort.abort();
    await expect(task).rejects.toThrow("REQUEST_CANCELLED");
    const poll = await fetch("http://localhost:9991/api/poll");
    expect(((await poll.json()) as { tasks: unknown[] }).tasks).toHaveLength(0);
  } finally {
    await bridge.stop();
  }
});

test("bridge bounds queued bytes and releases capacity when requests cancel", async () => {
  const { agentContext } = await import("../src/agent/context.js");
  const bridge = new PackBridge(9992);
  bridge.start();
  try {
    await fetch("http://localhost:9992/api/hello", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ worldName: "test", players: [] }),
    });
    await expect(bridge.runCommand("x".repeat(2_097_152))).rejects.toThrow(
      "TASK_BYTES_LIMIT"
    );
    const abort = new AbortController();
    const context = {
      controllerKey: "budget",
      agentId: "budget",
      initialized: true,
      closed: false,
      signal: abort.signal,
    };
    const pending = agentContext.run(context, () =>
      Array.from({ length: 8 }, () => bridge.runCommand("x".repeat(1_000_000)))
    );
    const settled = Promise.allSettled(pending);
    await expect(bridge.runCommand("x".repeat(1_000_000))).rejects.toThrow(
      "BRIDGE_BACKPRESSURE"
    );
    abort.abort();
    await settled;
    const nextAbort = new AbortController();
    const next = agentContext.run(
      { ...context, signal: nextAbort.signal },
      () => bridge.runCommand("x".repeat(1_000_000))
    );
    nextAbort.abort();
    await expect(next).rejects.toThrow("REQUEST_CANCELLED");
  } finally {
    bridge.stop();
  }
});

test("scans leave room for others for ten seconds after an agent's task", async () => {
  await packHello();
  const start = Date.now();
  try {
    expect(bridge.world.gentleReads).toBe(false);
    const jump = bridge
      .enqueueTask({
        type: "agentOp",
        id: "agent-task",
        input: { action: "jump" },
      } as unknown as Task)
      .catch(() => undefined);
    expect(bridge.world.gentleReads).toBe(true);
    setSystemTime(start + 9000);
    expect(bridge.world.gentleReads).toBe(true);
    setSystemTime(start + 11_000);
    expect(bridge.world.gentleReads).toBe(false);
    await fetch(BASE + "/api/disconnect", { method: "POST" });
    await jump;
  } finally {
    setSystemTime();
  }
});

test("only current pack telemetry can change dispatch and it resets at disconnect", async () => {
  const registration = (await (await packHello()).json()) as {
    agentEventToken: string;
  };
  const sample = async (token: string) => {
    for (let i = 0; i < 2; i++)
      await fetch(BASE + "/api/metrics", {
        method: "POST",
        headers: { Authorization: "Bearer " + token },
        body: JSON.stringify({
          tickIntervalsMs: Array<number>(100).fill(80),
          work: {
            activeJobs: 2,
            bufferedOperations: 12,
            bufferedBytes: 100,
            yields: 7,
            identity: "omit",
          },
        }),
      });
  };
  const status = async () =>
    (
      (await (await fetch(BASE + "/api/status")).json()) as {
        performance: { dispatch: { budget: number; pack: unknown } };
      }
    ).performance.dispatch;
  await sample("old");
  expect((await status()).budget).toBe(640);
  expect(bridge.world.gentleReads).toBe(false);
  await sample(registration.agentEventToken);
  expect((await status()).budget).toBe(40);
  expect(bridge.world.gentleReads).toBe(true);
  expect((await status()).pack).toEqual({
    activeJobs: 2,
    bufferedOperations: 12,
    bufferedBytes: 100,
    yields: 7,
  });
  await fetch(BASE + "/api/disconnect", { method: "POST" });
  await packHello();
  await sample(registration.agentEventToken);
  expect(await status()).toMatchObject({ budget: 640, pack: null });
});

test("a replacement world cannot finish a scan, retry a lease or receive stale cleanup", async () => {
  const register = async (generation: string) => {
    const response = await fetch(BASE + "/api/hello", {
      method: "POST",
      body: JSON.stringify({
        agentGeneration: generation,
        worldName: "same",
        capabilities: PACK_CAPABILITIES,
      }),
    });
    expect(response.ok).toBe(true);
  };
  await register("a");
  const worldSignal = bridge.connectionSignal;
  await register("a");
  expect(bridge.connectionSignal).toBe(worldSignal);
  const tool = new BlockQueryTool();
  tool.setWorld(bridge.world);
  const pending = tool.execute({
    op: "read",
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 31, y: 7, z: 31 } },
    format: "rle",
  });
  const { tasks } = await packPoll();
  expect(tasks).toHaveLength(1);
  const first = tasks[0]!;
  expect(first["op"]).toBe("scan_region");
  await fetch(BASE + "/api/results", {
    method: "POST",
    body: JSON.stringify({
      generation: "a",
      results: [
        {
          id: first["id"],
          statusCode: 0,
          statusMessage: "ok",
          data: {
            offset: 0,
            count: first["count"],
            palette: [{ block: "minecraft:stone", states: {} }],
            indices: Array(first["count"] as number).fill(0),
          },
        },
      ],
    }),
  });
  trackArea(bridge.world, "owned_a");
  await register("b");
  expect(worldSignal.aborted).toBe(true);
  expect(await pending).toMatchObject({
    success: false,
    message: expect.stringContaining("World connection changed"),
  });
  expect(isAreaTracked(bridge.world, "owned_a")).toBe(false);
  await expect(
    agentContext.run(
      {
        worldSignal,
        controllerKey: "test",
        agentId: "test",
        initialized: true,
        closed: false,
        signal: undefined,
      },
      () => bridge.runCommand("say stale")
    )
  ).rejects.toMatchObject({ code: "WORLD_CHANGED", retryable: false });
  expect((await packPoll()).tasks).toEqual([]);
});

test("same-world reconnect cleans only orphaned names and never interrupts live leases", async () => {
  const hello = async (generation: string, worldName = "A") => {
    const r = await fetch(BASE + "/api/hello", {
      method: "POST",
      body: JSON.stringify({
        worldName,
        agentGeneration: generation,
        capabilities: PACK_CAPABILITIES,
      }),
    });
    expect(r.ok).toBe(true);
  };
  const disconnect = () => fetch(BASE + "/api/disconnect", { method: "POST" });
  const settle = async (statusCode: number) => {
    const { tasks } = await packPoll();
    expect(tasks.map((task) => task["cmd"])).toEqual([
      "tickingarea remove mcpld_owned",
      "tickingarea remove mcprd_owned",
    ]);
    await fetch(BASE + "/api/results", {
      method: "POST",
      body: JSON.stringify({
        generation: "g",
        results: tasks.map((t) => ({
          id: t["id"],
          statusCode,
          statusMessage: "ok",
        })),
      }),
    });
  };
  await hello("g");
  const signal = bridge.connectionSignal;
  for (const name of ["mcpld_owned", "mcprd_owned"])
    trackArea(bridge.world, name);
  await hello("g");
  expect((await packPoll()).tasks).toEqual([]);
  await disconnect();
  await hello("g");
  expect(signal.aborted).toBe(true);
  await settle(-1);
  expect(isAreaTracked(bridge.world, "mcprd_owned")).toBe(true);
  await disconnect();
  await hello("g");
  await settle(0);
  expect(isAreaTracked(bridge.world, "mcprd_owned")).toBe(false);
  trackArea(bridge.world, "other");
  await disconnect();
  await hello("g", "B");
  expect((await packPoll()).tasks).toEqual([]);
  expect(isAreaTracked(bridge.world, "other")).toBe(false);
  await packHello();
  trackArea(bridge.world, "legacy");
  await disconnect();
  await packHello();
  expect((await packPoll()).tasks).toEqual([]);
});
