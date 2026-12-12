import { afterEach, beforeEach, expect, test } from "bun:test";
import { PackBridge } from "../src/transport/pack-bridge.js";
import {
  PACK_REVISION,
  PACK_LIMITS,
  PACK_CAPABILITIES,
  supportsRevision,
  type HelloResponse,
  type PollResponse,
} from "../src/transport/task-protocol.js";

const url = "http://127.0.0.1:9987/api/";
let bridge: PackBridge;
beforeEach(() => {
  bridge = new PackBridge(9987);
  bridge.start();
});
afterEach(() => bridge.stop());
const post = (path: string, body: unknown, token?: string) =>
  fetch(url + path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: token ? { authorization: "Bearer " + token } : {},
  });
const registration = {
  protocolRevision: PACK_REVISION,
  limits: PACK_LIMITS,
  capabilities: { ...PACK_CAPABILITIES, simulatedPlayer: false },
  rosterRevision: 0,
  players: [{ name: "Alex" }],
  localPlayer: { name: "Alex" },
};
async function hello(generation: string) {
  const reply = (await (
    await post("hello", { ...registration, generation })
  ).json()) as HelloResponse;
  expect(supportsRevision(reply)).toBe(true);
  expect(reply.capabilities?.initialReadDispatch).toBe(true);
  return reply.agentEventToken!;
}

test("world registration protects the new roster and heartbeat against delayed requests", async () => {
  const token = await hello("old");
  const signal = bridge.connectionSignal;
  const current = await hello("new");
  expect(current).not.toBe(token);
  expect(signal.aborted).toBe(true);
  expect(bridge.agentGeneration).toBeNull();
  const session = bridge["session"];
  session.lastPollAt = 123;
  for (const endpoint of ["event", "metrics", "results", "disconnect"]) {
    const payload = {
      type: "playerLeave",
      playerName: "Alex",
      rosterRevision: 1,
      tickIntervalsMs: [50],
      results: [],
    };
    for (const [generation, key] of [
      ["old", current],
      ["new", token],
      ["new", undefined],
    ] as const)
      expect(
        (await post(endpoint, { ...payload, generation }, key)).status
      ).toBe(409);
  }
  expect(
    (await post("results", { generation: "new", results: [{}] }, current))
      .status
  ).toBe(400);
  expect(await (await fetch(url + "poll")).json()).toMatchObject({
    connected: false,
  });
  expect(bridge.isConnected).toBe(true);
  expect(bridge.localPlayerData?.name).toBe("Alex");
  expect(session.lastPollAt).toBe(123);
});
test("a current bounded snapshot repairs gaps without resurrecting older players", async () => {
  const generation = "world";
  const token = await hello(generation);
  const snapshot = (rosterRevision: number, players: unknown[]) =>
    post(
      "metrics",
      { generation, tickIntervalsMs: [50], rosterRevision, players },
      token
    );
  const leave = (rosterRevision: number) =>
    post(
      "event",
      { type: "playerLeave", playerName: "Alex", rosterRevision, generation },
      token
    );
  await leave(2);
  expect(bridge.playersData).toHaveLength(0);
  await snapshot(2, [{ name: "Sam" }]);
  await snapshot(1, [{ name: "Alex" }]);
  expect(await hello(generation)).toBe(token);
  expect(bridge.localPlayerData?.name).toBe("Sam");
  await snapshot(4, [{ name: "Alex" }]);
  await leave(3);
  expect(
    (await snapshot(5, Array(PACK_LIMITS.roster + 1).fill({ name: "x" })))
      .status
  ).toBe(400);
  expect(bridge.localPlayerData?.name).toBe("Alex");
  expect((await post("disconnect", { generation }, token)).ok).toBe(true);
  expect(bridge.isConnected).toBe(false);
  expect(await hello(generation)).not.toBe(token);
});
test("world-only read dispatch works independently of simulated players", async () => {
  const token = await hello("one");
  const read = bridge.enqueueTask({
    type: "blockQueryOp",
    op: "get",
    id: "read",
    x: 0,
    y: 4,
    z: 0,
  });
  const response = (await (
    await fetch(url + "poll", { headers: { "X-MCP-Poll": token } })
  ).json()) as PollResponse;
  expect(response.dispatch?.generation).toBe("one");
  const result = { id: "read", statusCode: 0, statusMessage: "ok" };
  await post("results", { generation: "one", results: [result] }, token);
  expect(await read).toEqual(result);
});
test("old hello pairs stay compatible and mismatched limits cannot replace a registration", async () => {
  const legacy = (await (
    await post("hello", { players: [] })
  ).json()) as HelloResponse;
  expect(supportsRevision(legacy)).toBe(false);
  expect(
    (await post("event", { type: "playerJoin", playerName: "Alex" })).ok
  ).toBe(true);
  expect(
    (
      await post("hello", {
        ...registration,
        generation: "new",
        limits: { ...PACK_LIMITS, results: 1 },
      })
    ).status
  ).toBe(400);
  expect(bridge.localPlayerData?.name).toBe("Alex");
});
