import { afterEach, expect, test } from "bun:test";
import { ResultOutbox } from "../behavior-pack/src/result-outbox.js";
import { ReadInbox, runTaskBatch } from "../behavior-pack/src/task-results.js";
import { agentContext } from "../src/agent/context.js";
import {
  PackBridge,
  type PollResponse,
  type ReadDispatch,
  type TaskResult,
} from "../src/transport/pack-bridge.js";

const url = "http://127.0.0.1:9979/api/";
let bridge: PackBridge;
afterEach(() => bridge.stop());
async function hello(agentGeneration = "one", readDispatch = true) {
  const res = await fetch(url + "hello", {
    method: "POST",
    body: JSON.stringify({
      capabilities: {
        simulatedPlayer: true,
        resultReceipts: true,
        readDispatch,
      },
      agentGeneration,
    }),
  });
  return ((await res.json()) as { agentEventToken: string }).agentEventToken;
}
async function poll(token: string, ack = "") {
  return (await (
    await fetch(url + "poll", {
      headers: { "X-MCP-Poll": token, "X-MCP-Dispatch": ack },
    })
  ).json()) as PollResponse;
}
const result = (id: string) => ({ id, statusCode: 0, statusMessage: "ok" });
const packet = (...ids: string[]) =>
  JSON.stringify({ generation: "one", results: ids.map(result) });
async function post(body: string, next = "", ack = "", status = 200) {
  const res = await fetch(url + "results", {
    method: "POST",
    body,
    headers: {
      ...(next ? { "X-MCP-Next": next } : {}),
      "X-MCP-Dispatch": ack,
    },
  });
  expect(res.status).toBe(status);
  return (await res.json()) as { ok: boolean; dispatch?: ReadDispatch };
}
const query = (id: string) =>
  bridge.enqueueTask({
    id,
    type: "blockQueryOp",
    op: "get",
    x: 1,
    y: 1,
    z: 1,
  });
async function setup(enabled = true) {
  bridge = new PackBridge(9979);
  bridge.start();
  const token = await hello("one", enabled);
  const parent = bridge.enqueueTask({
    type: "cmd",
    cmd: "time set day",
    id: "parent",
  });
  const initial = await poll(token);
  expect(initial.tasks.map((t) => t.id)).toEqual(["parent"]);
  return { token, parent, initial };
}

test("lost result reply recovers one dispatch across hello and poll without crossing a command", async () => {
  const { token, parent, initial } = await setup();
  const first = query("a");
  const barrier = bridge.enqueueTask({
    type: "cmd",
    cmd: "time set night",
    id: "barrier",
  });
  const later = query("b");
  const outbox = new ResultOutbox<TaskResult>();
  const inbox = new ReadInbox("one");
  const executed: string[] = [];
  let lost: ReadDispatch | undefined;
  await expect(
    runTaskBatch(
      initial.tasks,
      async (t) => {
        executed.push(t.id);
        return result(t.id);
      },
      () =>
        outbox.flush("one", async (body) => {
          lost = (await post(body, token)).dispatch;
          throw new Error("lost reply");
        }),
      Date.now,
      () => false,
      (r) => outbox.retain(r)
    )
  ).rejects.toThrow("lost reply");
  await parent;
  expect(lost?.tasks.map((t) => t.id)).toEqual(["a"]);
  expect(await hello()).toBe(token);
  const epoch = bridge.readEpoch;
  expect((await post(packet("parent"), token)).dispatch).toEqual(lost);
  // The real outbox retries with no request for new work, then polls.
  await outbox.flush("one", (body) => post(body));
  expect((await poll("stale")).connected).toBe(false);
  const recovered = (await poll(token)).dispatch!;
  expect(recovered).toEqual(lost!);
  expect(bridge.readEpoch).toBe(epoch);
  executed.push(...inbox.accept(recovered).map((t) => t.id));
  expect(inbox.accept(recovered)).toEqual([]);
  expect(executed).toEqual(["parent", "a"]);
  expect(
    (await post(packet("a"), token, inbox.accepted)).dispatch
  ).toBeUndefined();
  await first;
  expect((await post(packet("parent"), token)).dispatch).toBeUndefined();
  expect((await poll(token)).tasks.map((t) => t.id)).toEqual(["barrier", "b"]);
  await post(packet("barrier", "b"));
  await Promise.all([barrier, later]);
});

test("follow-up work observes cancellation and cannot cross a world generation", async () => {
  const { token, parent } = await setup();
  const cancelled = new AbortController();
  const request = agentContext
    .run(
      {
        controllerKey: "x",
        agentId: "x",
        initialized: true,
        closed: false,
        signal: cancelled.signal,
      },
      () => query("a")
    )
    .catch((e) => String(e));
  const remaining = query("b").catch((e) => String(e));
  await post(packet("parent"), "stale", "", 409);
  const offered = (await post(packet("parent"), token)).dispatch!;
  await parent;
  expect(offered.tasks).toHaveLength(2);
  cancelled.abort();
  expect(await request).toContain("REQUEST_CANCELLED");
  const retry = (await poll(token)).dispatch!;
  expect(retry.dispatchId).toBe(offered.dispatchId);
  expect(retry.tasks.map((t) => t.id)).toEqual(["b"]);
  const fresh = await hello("two");
  expect(await remaining).toContain("disconnected");
  expect(fresh).not.toBe(token);
  await post(packet("parent"), token, "", 409);
  expect((await poll(token)).connected).toBe(false);
  expect(() => new ReadInbox("two").accept(retry)).toThrow();
  expect(() =>
    new ReadInbox("one").accept({
      ...retry,
      tasks: [{ type: "cmd" }] as unknown as ReadDispatch["tasks"],
    })
  ).toThrow();
  const current = query("current").catch(() => {});
  expect((await poll(fresh)).tasks.map((t) => t.id)).toEqual(["current"]);
  bridge.stop();
  await current;
});

test("a dependent read can arrive after settlement and a duplicate cannot dequeue another batch", async () => {
  const { token, parent } = await setup();
  const next = parent.then(() => query("first"));
  const batch = (await post(packet("parent"), token)).dispatch!;
  expect(batch.tasks.map((t) => t.id)).toEqual(["first"]);
  const later = query("later");
  await post(packet("first"), "", batch.dispatchId);
  await next;
  expect((await post(packet("parent"), token)).dispatch).toBeUndefined();
  expect((await poll(token)).tasks.map((t) => t.id)).toEqual(["later"]);
  await post(packet("later"));
  await later;
});

test("a pack without read dispatch keeps separate result and poll responses", async () => {
  const { token, parent } = await setup(false);
  const next = query("read");
  expect(await post(packet("parent"), token)).toEqual({ ok: true });
  await parent;
  expect((await poll(token)).tasks.map((t) => t.id)).toEqual(["read"]);
  await post(packet("read"));
  await next;
});

test("a second lost reply recovers the child batch, never the acknowledged parent", async () => {
  const { token, parent } = await setup();
  const first = query("first");
  const one = (await post(packet("parent"), token)).dispatch!;
  await parent;
  const next = query("next");
  const two = (await post(packet("first"), token, one.dispatchId)).dispatch!;
  await first;
  expect(two.dispatchId).not.toBe(one.dispatchId);
  expect(two.tasks.map((t) => t.id)).toEqual(["next"]);
  expect((await post(packet("parent"), token)).dispatch).toBeUndefined();
  expect((await poll(token, one.dispatchId)).dispatch).toEqual(two);
  await post(packet("next"), "", two.dispatchId);
  await next;
});

test("an oversized query remains at the front for ordinary polling", async () => {
  const { token, parent } = await setup();
  const large = bridge.enqueueTask({
    id: "large",
    type: "blockQueryOp",
    op: "catalog",
    prefix: "a".repeat(256 * 1024),
  });
  const small = query("small");
  expect((await post(packet("parent"), token)).dispatch).toBeUndefined();
  await parent;
  const { tasks } = await poll(token);
  expect(tasks.map((t) => t.id).sort()).toEqual(["large", "small"]);
  await post(packet("large", "small"));
  await Promise.all([large, small]);
});

test("only pure initial read batches are recoverable and skipped writes are never replayed", async () => {
  bridge = new PackBridge(9979);
  bridge.start();
  const res = await fetch(url + "hello", {
    method: "POST",
    body: JSON.stringify({
      agentGeneration: "one",
      capabilities: {
        simulatedPlayer: true,
        resultReceipts: true,
        readDispatch: true,
        initialReadDispatch: true,
      },
    }),
  });
  const { agentEventToken: token } = (await res.json()) as {
    agentEventToken: string;
  };
  const first = query("r1");
  const dispatch = (await poll(token)).dispatch!;
  expect(dispatch.tasks.map((t) => t.id)).toEqual(["r1"]);
  expect((await poll(token)).dispatch).toEqual(dispatch);
  await post(packet("r1"), "", dispatch.dispatchId);
  await first;
  const write = bridge
    .enqueueTask({ type: "cmd", cmd: "time set day", id: "w" })
    .catch((e) => e);
  const read = query("r2");
  expect((await poll(token)).tasks.map((t) => t.id)).toEqual(["w", "r2"]);
  await post(
    JSON.stringify({
      generation: "one",
      results: [
        { ...result("w"), notStarted: true, statusCode: -1 },
        result("r2"),
      ],
    })
  );
  expect(await write).toMatchObject({
    outcome: "not_started",
    retryable: false,
  });
  await read;
  expect(
    bridge.operationReceipts.read("w", JSON.stringify(["admin", "admin"]))
      ?.outcome
  ).toBe("not_started");
});
