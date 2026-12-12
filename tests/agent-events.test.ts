import { expect, test } from "bun:test";
import { once } from "node:events";
import type { Server } from "node:http";
import { AgentEvents } from "../src/agent/events.js";
import { AgentService } from "../src/agent/service.js";
import { agentContext } from "../src/agent/context.js";
import type { AgentSnapshot, AgentTask } from "../src/agent/protocol.js";
import {
  PackBridge,
  type Task,
  type TaskResult,
} from "../src/transport/pack-bridge.js";
import {
  notifyAgentChange,
  notifyJobCompletion,
  takeJobCompletions,
  takeAgentChanges,
} from "../behavior-pack/src/agent-events.js";

test("events close lost-wakeup races and isolate owners and action receipts", async () => {
  const events = new AgentEvents();
  const before = events.version("a", "owner");
  events.publish({ agent: "a", owner: "owner", kind: "damage" });
  await events.wait("a", "owner", before, 1000);
  let woke = false;
  const pending = events
    .wait("a", "owner", 0, 1000, undefined, "action")
    .then(() => {
      woke = true;
    });
  events.publish({
    agent: "a",
    owner: "other",
    kind: "action",
    actionId: "action",
  });
  events.publish({
    agent: "a",
    owner: "owner",
    kind: "action",
    actionId: "other",
  });
  events.publish({ agent: "a", owner: "owner", kind: "threat" });
  await Promise.resolve();
  expect(woke).toBe(false);
  events.publish({
    agent: "a",
    owner: "owner",
    kind: "action",
    actionId: "action",
  });
  await pending;
  expect(woke).toBe(true);
});

test("restart and abort release waiters; cache and native outbox stay bounded", async () => {
  const events = new AgentEvents();
  const abort = new AbortController();
  const cancelled = events.wait("a", "owner", 0, 1000, abort.signal);
  abort.abort();
  await cancelled;
  const restarted = events.wait("a", "owner", 0, 1000);
  events.reset();
  await restarted;
  for (let i = 0; i < 4200; i++)
    events.publish({ agent: String(i), owner: "owner", kind: "damage" });
  expect(events.version("0", "owner")).toBe(0);
  expect(events.version("4199", "owner")).toBeGreaterThan(0);
  takeAgentChanges();
  for (let i = 0; i < 400; i++) notifyAgentChange("same", "owner", "threat");
  expect(takeAgentChanges()).toHaveLength(1);
  for (let i = 0; i < 400; i++) notifyAgentChange(String(i), "owner", "damage");
  expect(takeAgentChanges()).toHaveLength(256);
  expect(takeAgentChanges()).toHaveLength(0);
});

test("completion hints are bounded and isolated across job scopes and agent events", async () => {
  const events = new AgentEvents();
  let woke = false;
  const pending = events.waitForJob("id", "admin:a", 1000).then(() => {
    woke = true;
  });
  events.completeJob("id", "admin:b");
  events.publish({ agent: "id", owner: "admin:a", kind: "action" });
  await Bun.sleep(1);
  expect(woke).toBe(false);
  events.completeJob("id", "admin:a");
  await pending;
  await events.waitForJob("id", "admin:a", 1000);
  expect(woke).toBe(true);
  events.reset();
  const signal = new AbortController();
  const aborted = events.waitForJob("id", "admin:a", 1000, signal.signal);
  signal.abort();
  await aborted;
  await events.waitForJob("lost", "admin:a", 5);
  for (let i = 0; i < 100; i++) notifyJobCompletion(String(i), "admin:a");
  expect(takeJobCompletions()).toHaveLength(64);
  expect(takeJobCompletions()).toHaveLength(0);
}, 500);

test("native event endpoint requires token, matching generation and bounded valid changes", async () => {
  const bridge = new PackBridge(0, 1000, 30, "127.0.0.1");
  bridge.start();
  const server = (bridge as unknown as { httpServer: Server }).httpServer;
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No server address");
  const base = `http://127.0.0.1:${address.port}`;
  const hello = async (generation: string) => {
    const response = await fetch(`${base}/api/hello`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentGeneration: generation,
        capabilities: {
          simulatedPlayer: true,
          agentEvents: true,
          jobEvents: true,
        },
        players: [],
      }),
    });
    return ((await response.json()) as { agentEventToken: string })
      .agentEventToken;
  };
  const post = (
    token: string,
    generation = "g",
    changes: unknown = [{ agent: "a", owner: "owner", kind: "damage" }],
    jobs?: unknown
  ) =>
    fetch(`${base}/api/agent-events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ generation, changes, jobs }),
    });
  try {
    const token = await hello("g");
    expect((await post(token, "g", [], [{ id: "j", scope: 0 }])).status).toBe(
      400
    );
    const jobs = [{ id: "j", scope: "admin:a" }];
    expect((await post(token, "old", [], jobs)).status).toBe(409);
    const job = bridge.waitForJob("j", "admin:a", "g", 1000);
    expect((await post(token, "g", [], jobs)).status).toBe(200);
    await job;
    expect((await post("wrong")).status).toBe(401);
    expect((await post(token, "old")).status).toBe(409);
    expect(
      (
        await post(
          token,
          "g",
          Array.from({ length: 257 }, () => ({}))
        )
      ).status
    ).toBe(400);
    expect(
      (
        await post(token, "g", [
          { agent: "a", owner: "owner", kind: "invalid" },
        ])
      ).status
    ).toBe(400);
    expect(bridge.agentEventVersion("a", "owner")).toBe(0);
    expect((await post(token)).status).toBe(200);
    expect(bridge.agentEventVersion("a", "owner")).toBeGreaterThan(0);
    expect(bridge.agentEventVersion("a", "other")).toBe(0);
    const waiting = bridge.waitForAgentEvent(
      "a",
      "owner",
      "g",
      bridge.agentEventVersion("a", "owner"),
      1000
    );
    const replacement = await hello("replacement");
    await waiting;
    expect(bridge.agentEventVersion("a", "owner")).toBe(0);
    expect(replacement).not.toBe(token);
    expect((await post(token, "replacement")).status).toBe(401);
  } finally {
    bridge.stop();
  }
});

function serviceFixture(notify = true, signal?: AbortSignal) {
  const events = new AgentEvents();
  const calls: AgentTask[] = [];
  const snapshot: AgentSnapshot = {
    agent_id: "a",
    identity: "a",
    generation: "g",
    lifecycle: "alive",
    player_name: "Test",
    display_name: "Test",
    entity_id: "entity",
    action: null,
  };
  const bridge = {
    isConnected: true,
    agentGeneration: "g",
    supportsAgentEvents: true,
    agentEventVersion: (agent: string, owner: string, action?: string) =>
      events.version(agent, owner, action),
    agentCombatEventVersion: (agent: string, owner: string) =>
      events.combatVersion(agent, owner),
    waitForAgentEvent: (
      agent: string,
      owner: string,
      _generation: string,
      after: number,
      timeout: number,
      signal?: AbortSignal,
      action?: string
    ) => events.wait(agent, owner, after, timeout, signal, action),
    enqueueTask: async (task: Task): Promise<TaskResult> => {
      if (task.type !== "agentOp") throw new Error("Unexpected task");
      calls.push(task);
      const complete = task.input.action === "status";
      if (!complete && notify)
        events.publish({
          agent: "a",
          owner: task.owner,
          kind: "action",
          actionId: task.input.request_id!,
        });
      return {
        id: task.id,
        statusCode: 0,
        statusMessage: "ok",
        data: {
          ...snapshot,
          action: {
            action_id: "request",
            action: "move",
            state: complete ? "completed" : "running",
            elapsed_ticks: 0,
            reason: null,
            evidence: {},
          },
        },
      };
    },
  };
  const service = new AgentService(bridge, { MCP_AGENT_MODE: "manual" });
  const ctx = {
    agentId: "connection",
    controllerKey: "owner",
    initialized: true,
    closed: false,
    signal,
  };
  service.opened(ctx);
  return { service, ctx, calls, events, bridge };
}

test("AgentService reconciles completion arriving before the initial action result without a sleep", async () => {
  const { service, ctx, calls } = serviceFixture();
  const result = await Promise.race([
    agentContext.run(ctx, () =>
      service.execute({
        action: "move",
        agent_id: "a",
        request_id: "request",
        duration_ms: 100,
        wait_ms: 2000,
      })
    ),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Lost completion wake")), 250)
    ),
  ]);
  expect(result.success).toBe(true);
  expect((result.data as AgentSnapshot).action?.state).toBe("completed");
  expect(calls.map((call) => call.input.action)).toEqual(["move", "status"]);
  await service.stop();
});

test("a dropped native hint reconciles once per second instead of polling every 150ms", async () => {
  const { service, ctx, calls } = serviceFixture(false);
  const started = Date.now();
  const result = await agentContext.run(ctx, () =>
    service.execute({
      action: "move",
      agent_id: "a",
      request_id: "request",
      duration_ms: 100,
      wait_ms: 2000,
    })
  );
  expect(result.success).toBe(true);
  expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  expect(calls.map((call) => call.input.action)).toEqual(["move", "status"]);
  await service.stop();
});

test("request cancellation wakes a receipt waiter and targets only its action", async () => {
  const abort = new AbortController();
  const { service, ctx, calls } = serviceFixture(false, abort.signal);
  const pending = agentContext.run(ctx, () =>
    service.execute({
      action: "move",
      agent_id: "a",
      request_id: "request",
      duration_ms: 100,
      wait_ms: 2000,
    })
  );
  setTimeout(() => abort.abort(), 10);
  const result = await pending;
  expect(result).toMatchObject({
    success: false,
    message: "REQUEST_CANCELLED",
  });
  expect(calls.map((call) => call.op)).toEqual(["command", "cancel"]);
  expect(calls[1]?.input.action_id).toBe("request");
  await service.stop();
});

test("closing a session wakes pending receipts without a stale status query", async () => {
  const { service, ctx, calls } = serviceFixture(false);
  const pending = agentContext.run(ctx, () =>
    service.execute({
      action: "move",
      agent_id: "a",
      request_id: "request",
      duration_ms: 100,
      wait_ms: 2000,
    })
  );
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  await service.closed(ctx);
  expect(await pending).toMatchObject({
    success: false,
    message: "SESSION_CLOSED",
  });
  expect(calls.map((call) => call.op)).toEqual(["command", "release"]);
});

test("combat cursors retain urgency through later ordinary wakes and reset/bound by owner", () => {
  const events = new AgentEvents();
  events.publish({ agent: "a", owner: "owner", kind: "damage" });
  const damage = events.combatVersion("a", "owner");
  expect(damage).toBe(events.version("a", "owner"));
  events.publish({
    agent: "a",
    owner: "owner",
    kind: "action",
    actionId: "move",
  });
  events.publish({ agent: "a", owner: "owner", kind: "navigation" });
  expect(events.combatVersion("a", "owner")).toBe(damage);
  expect(events.version("a", "owner")).toBeGreaterThan(damage);
  expect(events.combatVersion("a", "other")).toBe(0);
  events.publish({ agent: "a", owner: "owner", kind: "threat" });
  expect(events.combatVersion("a", "owner")).toBeGreaterThan(damage);
  events.reset();
  expect(events.combatVersion("a", "owner")).toBe(0);
  for (let i = 0; i < 4200; i++)
    events.publish({ agent: String(i), owner: "owner", kind: "threat" });
  expect(events.combatVersion("0", "owner")).toBe(0);
  expect(events.combatVersion("4199", "owner")).toBeGreaterThan(0);
});

test("combat urgency reads require an owned character and active controller", async () => {
  const { service, ctx, events } = serviceFixture();
  try {
    events.publish({ agent: "a", owner: "owner", kind: "damage" });
    expect(agentContext.run(ctx, () => service.combatChangeVersion("a"))).toBe(
      0
    );
    await agentContext.run(ctx, () =>
      service.execute({
        action: "move",
        agent_id: "a",
        request_id: "request",
        duration_ms: 100,
      })
    );
    expect(
      agentContext.run(ctx, () => service.combatChangeVersion("a"))
    ).toBeGreaterThan(0);
    expect(
      agentContext.run({ ...ctx, controllerKey: "other" }, () =>
        service.combatChangeVersion("a")
      )
    ).toBe(0);
    ctx.closed = true;
    expect(agentContext.run(ctx, () => service.combatChangeVersion("a"))).toBe(
      0
    );
  } finally {
    await service.stop();
  }
});
