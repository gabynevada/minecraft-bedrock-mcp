import { afterEach, expect, test } from "bun:test";
import { ResultOutbox } from "../behavior-pack/src/result-outbox.js";
import { runTaskBatch } from "../behavior-pack/src/task-results.js";
import {
  OperationReceipts,
  receiptOwner,
} from "../src/transport/operation-receipts.js";
import {
  PackBridge,
  PackTaskError,
  type TaskResult,
} from "../src/transport/pack-bridge.js";
import { agentContext, type AgentContext } from "../src/agent/context.js";

let bridge: PackBridge | undefined;
afterEach(() => bridge?.stop());
const owner = receiptOwner({ role: "agent", principal: "alice" });
const context: AgentContext = {
  controllerKey: "test",
  agentId: "test",
  initialized: true,
  closed: false,
  access: { role: "agent", principal: "alice" },
};

test("receipt cache isolates principals, bounds memory, and expires without claiming nonexecution", () => {
  let now = 0;
  const cache = new OperationReceipts(() => now, {
    entries: 2,
    bytes: 4096,
    ttlMs: 100,
  });
  cache.start("one", owner, "world-1");
  cache.settle("one", "unknown");
  expect(cache.read("one", "bob")).toBeUndefined();
  cache.complete({ id: "one", statusCode: 0, statusMessage: "ok" }, "world-2");
  expect(cache.read("one", owner)?.outcome).toBe("unknown");
  cache.complete({ id: "one", statusCode: 0, statusMessage: "ok" }, "world-1");
  expect(cache.read("one", owner)?.outcome).toBe("completed");
  cache.start("two", owner, "world-1");
  cache.start("three", owner, "world-1");
  expect(cache.read("one", owner)).toBeUndefined();
  now = 101;
  expect(cache.read("three", owner)).toBeUndefined();
});

test("outbox retains every completed prefix, retries delivery and never reexecutes tasks", async () => {
  const outbox = new ResultOutbox<TaskResult>();
  const executed: string[] = [];
  const delivered: string[] = [];
  await expect(
    runTaskBatch(
      ["one", "two", "three"],
      async (id) => {
        executed.push(id);
        return { id, statusCode: 0, statusMessage: "ok" };
      },
      () =>
        outbox.flush("world-1", async () => {
          throw new Error("connection lost");
        }),
      () => 0,
      () => true,
      (result) => outbox.retain(result)
    )
  ).rejects.toThrow("connection lost");
  await outbox.flush("world-1", async (body) => {
    const { results } = JSON.parse(body) as { results: TaskResult[] };
    delivered.push(...results.map((r) => r.id));
  });
  expect(delivered).toEqual(executed);
  expect(new Set(executed).size).toBe(executed.length);
});

test("outbox serializes once, preserving the completed result through retries and replacement", async () => {
  const outbox = new ResultOutbox<TaskResult>();
  let serializations = 0;
  const generation = 'world-"\\雪';
  const original = {
    id: "one",
    statusCode: 0,
    statusMessage: "ok",
    data: {
      toJSON() {
        serializations++;
        return 'one\\n"雪';
      },
    },
  };
  outbox.retain(original);
  original.statusMessage = "changed after completion";
  const bodies: string[] = [];
  await expect(
    outbox.flush(generation, async (body) => {
      bodies.push(body);
      throw new Error("offline");
    })
  ).rejects.toThrow("offline");
  await outbox.flush(generation, async (body) => {
    bodies.push(body);
    if (bodies.length === 2)
      outbox.retain({ id: "one", statusCode: 0, statusMessage: "replacement" });
  });
  expect(serializations).toBe(1);
  expect(bodies).toHaveLength(3);
  expect(bodies[1]).toBe(bodies[0]!);
  expect(JSON.parse(bodies[0]!)).toEqual({
    generation,
    results: [
      { id: "one", statusCode: 0, statusMessage: "ok", data: 'one\\n"雪' },
    ],
  });
  expect(JSON.parse(bodies[2]!)).toEqual({
    generation,
    results: [{ id: "one", statusCode: 0, statusMessage: "replacement" }],
  });
});

test("outbox bounds retained receipts and expires old results", async () => {
  let now = 0;
  const outbox = new ResultOutbox<{ id: string }>(() => now, {
    entries: 2,
    bytes: 1024,
    ttlMs: 100,
  });
  for (const id of ["one", "two"]) outbox.retain({ id });
  expect(() => outbox.retain({ id: "three" })).toThrow(
    "RESULT_OUTBOX_CAPACITY"
  );
  const delivered: string[] = [];
  await outbox.flush("world-1", async (body) => {
    const { results: rows } = JSON.parse(body) as { results: { id: string }[] };
    delivered.push(...rows.map((r) => r.id));
  });
  expect(delivered).toEqual(["one", "two"]);
  outbox.retain({ id: "expired" });
  now = 101;
  await outbox.flush("world-1", async () => {
    throw new Error("must not send expired receipts");
  });
});

test("oversized native details retain a compact receipt instead of losing completion evidence", async () => {
  const outbox = new ResultOutbox<TaskResult>(
    Date.now,
    { entries: 2, bytes: 1024, ttlMs: 100 },
    (result) => ({
      id: result.id,
      statusCode: result.statusCode,
      statusMessage: "native response retained without details",
      detailUnavailable: true,
    })
  );
  outbox.retain({
    id: "large",
    statusCode: 0,
    statusMessage: "ok",
    data: "x".repeat(1024),
  });
  const received: TaskResult[] = [];
  await outbox.flush("world-1", async (body) => {
    const { results } = JSON.parse(body) as { results: TaskResult[] };
    received.push(...results);
  });
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({
    id: "large",
    statusCode: 0,
    detailUnavailable: true,
  });
  expect(received[0]?.data).toBeUndefined();
});

test("losing a result acknowledgement leaves the follow-up read available after reconnect", async () => {
  bridge = new PackBridge(19938, 2000);
  bridge.start();
  const base = "http://127.0.0.1:19938/api";
  const hello = async () => {
    const response = await fetch(`${base}/hello`, {
      method: "POST",
      body: JSON.stringify({
        agentGeneration: "world-1",
        capabilities: { simulatedPlayer: true, resultReceipts: true },
        players: [],
      }),
    });
    expect(response.ok).toBe(true);
  };
  await hello();
  const outbox = new ResultOutbox<TaskResult>();
  const executed: string[] = [];
  let loseReply = true;
  const deliver = () =>
    outbox.flush("world-1", async (body) => {
      const response = await fetch(`${base}/results`, { method: "POST", body });
      expect(response.ok).toBe(true);
      if (loseReply) {
        loseReply = false;
        throw new Error("lost acknowledgement");
      }
    });
  const cycle = async () => {
    await deliver();
    const response = await fetch(`${base}/poll`);
    const { tasks } = (await response.json()) as {
      tasks: { id: string; type: string }[];
    };
    await runTaskBatch(
      tasks,
      async (task) => {
        executed.push(task.type);
        return { id: task.id, statusCode: 0, statusMessage: "ok" };
      },
      deliver,
      Date.now,
      () => false,
      (result) => outbox.retain(result)
    );
  };
  const followUp = bridge
    .runCommand("setblock 0 64 0 stone")
    .then(() => bridge!.blockQueryOp({ op: "get", x: 0, y: 64, z: 0 }));
  await expect(cycle()).rejects.toThrow("lost acknowledgement");
  expect(executed).toEqual(["cmd"]);
  await hello();
  await cycle();
  expect((await followUp).statusCode).toBe(0);
  expect(executed).toEqual(["cmd", "blockQueryOp"]);
});

test("late native results reconcile unknown operations and duplicate acknowledgements do not replay writes", async () => {
  const port = 19937;
  bridge = new PackBridge(port, 100);
  bridge.start();
  const base = `http://127.0.0.1:${port}`;
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  await post("/api/hello", {
    agentGeneration: "world-1",
    capabilities: { simulatedPlayer: true, resultReceipts: true },
    players: [],
  });
  const pending = agentContext.run(context, () =>
    bridge!.runCommand("give Alice stone")
  );
  const failure = pending.catch((error: unknown) => error);
  const poll = (await (await fetch(`${base}/api/poll`)).json()) as {
    tasks: { id: string }[];
  };
  const id = poll.tasks[0]!.id;
  const error = await failure;
  expect(error).toBeInstanceOf(PackTaskError);
  expect((error as PackTaskError).message).toContain(
    `minecraft://operations/${id}`
  );
  expect(bridge.operationReceipts.read(id, owner)?.outcome).toBe("unknown");
  const result = { id, statusCode: 0, statusMessage: "item given" };
  expect(
    (await post("/api/results", { generation: "old-world", results: [result] }))
      .status
  ).toBe(409);
  expect(bridge.operationReceipts.read(id, owner)?.outcome).toBe("unknown");
  const outbox = new ResultOutbox<TaskResult>();
  outbox.retain(result);
  let first = true;
  const deliver = async (body: string) => {
    const response = await fetch(`${base}/api/results`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(response.status).toBe(200);
    if (first) {
      first = false;
      throw new Error("response lost after server accepted receipt");
    }
  };
  await expect(outbox.flush("world-1", deliver)).rejects.toThrow(
    "response lost"
  );
  await outbox.flush("world-1", deliver);
  expect(bridge.operationReceipts.read(id, owner)?.result).toEqual(result);
  expect(
    bridge.operationReceipts.read(
      id,
      receiptOwner({ role: "agent", principal: "bob" })
    )
  ).toBeUndefined();
  expect(
    ((await (await fetch(`${base}/api/poll`)).json()) as { tasks: unknown[] })
      .tasks
  ).toEqual([]);

  const largeResult = agentContext.run(context, () =>
    bridge!.runCommand("testfor @e")
  );
  const compactFailure = largeResult.catch((error: unknown) => error);
  const next = (await (await fetch(`${base}/api/poll`)).json()) as {
    tasks: { id: string }[];
  };
  const largeId = next.tasks[0]!.id;
  await post("/api/results", {
    generation: "world-1",
    results: [
      {
        id: largeId,
        statusCode: 0,
        statusMessage: "ok",
        detailUnavailable: true,
      },
    ],
  });
  expect(await compactFailure).toBeInstanceOf(PackTaskError);
  expect(bridge.operationReceipts.read(largeId, owner)).toMatchObject({
    outcome: "completed",
    detailUnavailable: true,
  });
});

test("receipt replacement, duplicate completion and byte eviction keep an accurate running total", () => {
  let now = 1;
  const cache = new OperationReceipts(() => now, {
    entries: 5,
    bytes: 900,
    ttlMs: 50,
  });
  const response = { id: "a", statusCode: 0, statusMessage: "x".repeat(185) };
  cache.start("a", owner, "g");
  cache.complete(response, "g");
  cache.start("b", owner, "g");
  cache.complete(response, "g");
  expect(cache.read("a", owner)?.result).toEqual(response);
  cache.start("a", owner, "g");
  cache.start("c", owner, "g");
  expect(cache.read("b", owner)?.outcome).toBe("pending");
  cache.complete(response, "g");
  expect(cache.read("b", owner)).toBeUndefined();
  expect(cache.read("a", owner)?.result).toEqual(response);
  now = 51;
  expect(cache.read("c", owner)).toBeUndefined();
  cache.complete(response, "g");
  expect(cache.read("a", owner)).toBeUndefined();
});

test("read traffic cannot displace an unknown mutation, even with a full cache", () => {
  let now = 1;
  const cache = new OperationReceipts(() => now);
  cache.start("write", owner, "g");
  cache.settle("write", "unknown");
  for (let i = 0; i < 1024; i++) {
    const id = "read" + i;
    cache.start(id, owner, "g", true);
    cache.complete(
      {
        id,
        statusCode: 0,
        statusMessage: "ok",
        data: {
          toJSON() {
            throw Error("duplicated read serialization");
          },
        },
      },
      "g"
    );
  }
  expect(cache.read("write", owner)?.outcome).toBe("unknown");
  expect(cache.read("read0", owner)).toBeUndefined();
  expect(cache.read("read1023", owner)).toMatchObject({
    outcome: "completed",
    detailUnavailable: true,
  });
  cache.complete({ id: "write", statusCode: 0, statusMessage: "done" }, "g");
  expect(cache.read("write", owner)?.result?.statusMessage).toBe("done");
  now += 300000;
  expect(cache.read("write", owner)).toBeUndefined();
});

test("byte pressure, late reads and all-unknown eviction remain bounded", () => {
  const cache = new OperationReceipts(() => 0, {
    entries: 3,
    bytes: 1100,
    ttlMs: 100,
  });
  for (const id of ["a", "b"]) {
    cache.start(id, owner, "g");
    cache.settle(id, "unknown");
  }
  cache.start("late", owner, "g", true);
  cache.settle("late", "unknown");
  cache.complete(
    { id: "late", statusCode: 0, statusMessage: "ok", data: "recovered" },
    "g"
  );
  expect(cache.read("late", owner)?.result?.data).toBe("recovered");
  cache.start("c", owner, "g");
  cache.complete(
    { id: "c", statusCode: 0, statusMessage: "x".repeat(320) },
    "g"
  );
  expect(cache.read("a", owner)?.outcome).toBe("unknown");
  expect(cache.read("c", owner)).toBeUndefined();
  cache.start("d", owner, "g");
  cache.settle("d", "unknown");
  cache.start("e", owner, "g");
  expect(cache.read("e", owner)?.outcome).toBe("pending");
  expect(cache.read("a", owner)).toBeUndefined();
  expect(cache.read("d", owner)?.outcome).toBe("unknown");
});

test("large read traffic drains before it can displace a completed mutation", async () => {
  const box = new ResultOutbox<TaskResult>(Date.now, undefined, (r) => ({
    id: r.id,
    statusCode: r.statusCode,
    statusMessage: "compact",
    detailUnavailable: true,
  }));
  const ids = Array.from({ length: 20 }, (_, i) =>
    i ? String(i) : "mutation"
  );
  const delivered: string[] = [];
  let posts = 0;
  await runTaskBatch<string, TaskResult>(
    ids,
    async (id) => ({
      id,
      statusCode: 0,
      statusMessage: "ok",
      data: id === "mutation" ? {} : "x".repeat(180000),
    }),
    () =>
      box.flush("g", async (body) => {
        posts++;
        await Bun.sleep(1);
        delivered.push(
          ...JSON.parse(body).results.map((r: TaskResult) => r.id)
        );
      }),
    () => 0,
    () => false,
    (r, n) => box.retain(r, n),
    {
      underPressure: () => box.underPressure,
      skipped: () => {
        throw new Error("unexpected skip");
      },
    }
  );
  expect(posts).toBeGreaterThan(1);
  expect(delivered).toEqual(ids);
  expect(box.compacted).toBe(0);
});

test("a lost prefix POST retains known outcomes and proves only untouched suffixes never started", async () => {
  const box = new ResultOutbox<TaskResult>();
  const started: string[] = [];
  await expect(
    runTaskBatch<string, TaskResult>(
      ["read", "write1", "write2"],
      async (id) => {
        started.push(id);
        if (id === "write1") await Bun.sleep(5);
        return { id, statusCode: 0, statusMessage: "ok" };
      },
      () =>
        box.flush("g", async () => {
          throw new Error("lost reply");
        }),
      Date.now,
      () => true,
      (r, n) => box.retain(r, n),
      {
        underPressure: () => box.underPressure,
        skipped: (id) => ({
          id,
          statusCode: -1,
          statusMessage: "not executed",
          notStarted: true,
        }),
      }
    )
  ).rejects.toThrow("lost reply");
  expect(started).toEqual(["read", "write1"]);
  const rows: TaskResult[] = [];
  await box.flush("g", async (body) => {
    rows.push(...JSON.parse(body).results);
  });
  expect(rows.map((r) => [r.id, !!r.notStarted])).toEqual([
    ["read", false],
    ["write1", false],
    ["write2", true],
  ]);
});
