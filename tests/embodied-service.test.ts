import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentContext, type AgentContext } from "../src/agent/context.js";
import { usablePicture } from "../src/controller/embodied/vision.js";
import type { AgentTask } from "../src/agent/protocol.js";
import { AgentService } from "../src/agent/service.js";
import { hostedMemory } from "../src/controller/embodied/memory.js";
import { EmbodiedService } from "../src/controller/embodied/service.js";
import type { DecisionProvider } from "../src/controller/jev.js";
import { EmbodiedAgentTool } from "../src/tools/core/embodied-agent.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
const agent_id = "agent_demo_pip";
const create = {
  action: "create",
  name: "Pip",
  objective: "explore",
  request_id: "once",
};
function setup(
  provider?: DecisionProvider,
  intercept?: (task: AgentTask) => Promise<void>,
  env = { MCP_AGENT_MODE: "manual" }
) {
  const tasks: AgentTask[] = [];
  const directory = mkdtempSync(join(tmpdir(), "hosted-test-"));
  const world = new AbortController();
  const ctx: AgentContext = {
    controllerKey: "provisioner",
    agentId: "default",
    initialized: true,
    closed: false,
    worldSignal: world.signal,
    access: { role: "admin", principal: "admin" },
  };
  const agents = new AgentService(
    {
      isConnected: true,
      agentGeneration: "world",
      async enqueueTask(raw) {
        const task = raw as AgentTask;
        tasks.push(task);
        await intercept?.(task);
        const id =
          task.input.agent_id ?? "agent_demo_" + task.input.name?.toLowerCase();
        const self = {
          agent_id: id,
          name: id === agent_id ? "Pip" : "Scout",
          lifecycle: "alive",
          rotation: { x: 0, y: 0 },
          dimension: "minecraft:overworld",
          head_position: { x: 13, y: 64, z: 15 },
          health: 18,
          generation: "world",
          action: { state: "completed", evidence: { private: true } },
        };
        return {
          id: task.id,
          statusCode: 0,
          statusMessage: "ok",
          data:
            task.op === "observe"
              ? {
                  self,
                  ...(task.observation_profile === "glance"
                    ? {
                        glance: {
                          palette: [],
                          stride: 6,
                          rays: Array(48 * 27 * 6).fill(0),
                        },
                      }
                    : {}),
                  on_ground: true,
                  camera: { eye: self.head_position, yaw: 0, pitch: 0 },
                  generation: "world",
                  inventory: { selected_slot: 0, slots: [] },
                  visible: [],
                  blocks: [],
                }
              : self,
        };
      },
    },
    env
  );
  agents.opened(ctx);
  const supervisor = new EmbodiedService(agents, provider, directory);
  const tool = new EmbodiedAgentTool(supervisor);
  const call = (input: unknown) =>
    agentContext.run(ctx, () => tool.execute(input));
  cleanup.push(async () => {
    await supervisor.stop();
    await agents.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { world, call, tasks, supervisor, directory, agents, ctx };
}

const listen: DecisionProvider = {
  async choose() {
    return { choice: "listen", confidence: 1 };
  },
};
function pendingDecision() {
  const ready = Promise.withResolvers<void>();
  const contexts: (AgentContext | undefined)[] = [];
  const provider: DecisionProvider = {
    async choose(_, __, signal) {
      contexts.push(agentContext.getStore());
      ready.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      );
      throw new Error("CANCELLED");
    },
  };
  return { ready: ready.promise, provider, contexts };
}

test("preflight rejects missing Jev credentials and disabled agents before spawning", async () => {
  const a = setup();
  expect((await a.call(create)).message).toBe("TYPESAFE_API_KEY_REQUIRED");
  expect(a.tasks).toHaveLength(0);
  const b = setup(listen, undefined, { MCP_AGENT_MODE: "off" });
  expect((await b.call(create)).message).toBe("AGENT_DISABLED");
  expect(b.tasks).toHaveLength(0);
});

test("concurrent retries coalesce, pause retains limits and objective replaces permissions only once", async () => {
  const model = pendingDecision();
  const { call, tasks, ctx, agents } = setup(model.provider);
  const request = { ...create, allow_mining: true, max_model_calls: 2 };
  const [a, b] = await Promise.all([call(request), call(request)]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({
    success: true,
    data: { agent_id, state: "running" },
  });
  expect(tasks.filter((t) => t.input.action === "create")).toHaveLength(1);
  expect((await call(create)).message).toBe("REQUEST_ID_CONFLICT");
  await model.ready;
  expect(model.contexts).toEqual([undefined]);
  await agents.closed(ctx);
  agents.opened(ctx);
  expect(tasks.some((t) => t.op === "release")).toBe(false);
  const pause = await call({ action: "pause", agent_id });
  expect(pause.data).toMatchObject({
    state: "paused",
    health: 18,
    model_calls: 1,
    actions: 0,
  });
  expect((await call({ action: "start", agent_id })).message).toBe(
    "ALREADY_RUNNING"
  );
  const update = {
    action: "objective",
    agent_id,
    objective: "survive",
    request_id: "again",
  };
  const next = await call(update);
  expect(next.data).toMatchObject({
    state: "running",
    plan: { allow_mining: false, self_defense: true },
  });
  expect(await call(update)).toEqual(next);
  expect(tasks.filter((t) => t.op === "delegate")).toHaveLength(2);
  expect(tasks.filter((t) => t.op === "release")).toHaveLength(1);
  expect((await call({ action: "stop", agent_id })).data).toMatchObject({
    state: "stopped",
  });
  expect(tasks.filter((t) => t.op === "release")).toHaveLength(2);
  expect(tasks.some((t) => t.input.action === "remove")).toBe(false);
});

test("independent workers have distinct leases and shutdown drains a paused worker", async () => {
  const model = pendingDecision();
  const { call, tasks, supervisor } = setup(model.provider);
  const [a, b] = await Promise.all([
    call(create),
    call({ ...create, name: "Scout", request_id: "other" }),
  ]);
  expect(a.success && b.success).toBe(true);
  const owners = tasks
    .filter((t) => t.op === "delegate")
    .map((t) => t.delegate_owner!);
  expect(new Set(owners).size).toBe(2);
  expect((await call({ action: "pause", agent_id })).success).toBe(true);
  expect(
    (await call({ action: "status", agent_id: "agent_demo_scout" })).data
  ).toMatchObject({ state: "running" });
  await supervisor.stop();
  expect(
    tasks
      .filter((t) => t.op === "release")
      .map((t) => t.owner)
      .sort()
  ).toEqual(owners.sort());
  expect((await call(create)).message).toBe("SERVER_STOPPING");
});

test("failed handoff returns the new character ID and closes both controllers without model spend", async () => {
  const model = pendingDecision();
  const { call, tasks } = setup(model.provider, async (task) => {
    if (task.op === "delegate") throw new Error("private detail");
  });
  const result = await call(create);
  expect(result).toMatchObject({
    success: false,
    message: "HANDOFF_RESULT_UNKNOWN",
    outcome: "unknown",
    retryable: false,
    data: { agent_id, created: true },
  });
  expect(await call(create)).toEqual(result);
  expect(tasks.filter((t) => t.op === "release")).toHaveLength(2);
  expect(model.contexts).toHaveLength(0);
  expect((await call({ action: "list" })).data).toEqual({ agents: [] });
});

test("lost action receipt blocks replacement and restart, removal clears only this player's memory", async () => {
  const sent = Promise.withResolvers<void>();
  const { call, tasks, directory } = setup(listen, async (task) => {
    if (task.input.action === "wait") {
      sent.resolve();
      throw new Error("lost receipt");
    }
  });
  expect((await call(create)).success).toBe(true);
  await sent.promise;
  expect(
    (await call({ action: "objective", agent_id, objective: "explore" }))
      .message
  ).toBe("RESULT_UNKNOWN");
  expect((await call({ action: "start", agent_id })).message).toBe(
    "RESULT_UNKNOWN"
  );
  expect(tasks.filter((t) => t.input.action === "wait")).toHaveLength(1);
  const memory = hostedMemory(directory, agent_id);
  const pending = await memory.load();
  expect(pending.episodes).toHaveLength(1);
  const other = hostedMemory(directory, "agent_demo_scout");
  await other.save(pending);
  expect((await call({ action: "remove", agent_id })).data).toMatchObject({
    removed: true,
    memory_removed: true,
  });
  expect((await memory.load()).episodes).toHaveLength(0);
  expect(await other.load()).toEqual(pending);
  expect((await call({ action: "status", agent_id })).message).toBe(
    "EMBODIED_AGENT_NOT_FOUND"
  );
});

test("a world disconnect ends a paused worker without spending another model call", async () => {
  const model = pendingDecision();
  const { call, tasks, world } = setup(model.provider);
  await call(create);
  await model.ready;
  await call({ action: "pause", agent_id });
  world.abort();
  await Bun.sleep(0);
  expect((await call({ action: "status", agent_id })).data).toMatchObject({
    state: "stopped",
    result: { reason: "CANCELLED", actions: 0, model_calls: 1 },
  });
  expect(tasks.filter((t) => t.op === "release")).toHaveLength(1);
  expect(model.contexts).toHaveLength(1);
});

test("controller restart retains a per-character journal without automatically resuming work", async () => {
  const { call, agents, directory, supervisor, ctx } = setup(listen);
  await call({ ...create, max_actions: 1 });
  const saved = hostedMemory(directory, agent_id);
  for (let i = 0; i < 100; i++) {
    if ((await saved.load()).episodes[0]?.result === "completed") break;
    await Bun.sleep(5);
  }
  await supervisor.stop();
  const seen: unknown[] = [];
  const next = new EmbodiedService(
    agents,
    {
      async choose(state) {
        seen.push(state);
        return { choice: "listen", confidence: 1 };
      },
    },
    directory
  );
  cleanup.unshift(() => next.stop());
  const tool = new EmbodiedAgentTool(next);
  await agentContext.run(ctx, async () => {
    expect((await tool.execute({ action: "list" })).data).toEqual({
      agents: [],
    });
    expect(seen).toHaveLength(0);
    const started = await tool.execute({
      action: "start",
      agent_id,
      max_actions: 1,
    });
    expect(started.success).toBe(true);
    for (let i = 0; i < 100 && !seen.length; i++) await Bun.sleep(5);
    expect(seen[0]).toMatchObject({
      history: { episodes: [{ skill: "listen", result: "completed" }] },
    });
  });
});

test("an admin can replace an active intent with a fresh bounded intent and new permissions", async () => {
  const model = pendingDecision();
  const { call } = setup(model.provider);
  const start = await call({
    action: "create",
    name: "Pip",
    mode: "role",
    intent: "Stay with Sam.",
    permissions: { chat: true },
    players: ["Sam"],
  });
  expect(start.data).toMatchObject({
    plan: { mode: "role", objective: "intent", cooperate: true },
  });
  await model.ready;
  const update = {
    action: "intent",
    agent_id,
    intent: "Look for Kai",
    request_id: "update",
    max_model_calls: 2,
  };
  const changed = await call(update);
  expect(changed.data).toMatchObject({
    state: "running",
    plan: {
      objective: "intent",
      intent: "Look for Kai",
      mode: "task",
      cooperate: false,
      max_model_calls: 2,
    },
  });
  expect(await call(update)).toEqual(changed);
  expect((await call({ ...update, objective: "craft" })).success).toBe(false);
});

test("a hosted worker gets only its bound first-person picture and projected state", async () => {
  const sent = Promise.withResolvers<{
    state: unknown;
    image: string | undefined;
  }>();
  const { call, tasks } = setup({
    async choose(state, _, __, context) {
      sent.resolve({ state, image: context?.firstPersonPng });
      return { choice: "request_plan", confidence: 1 };
    },
  });
  expect(
    (await call({ ...create, vision: "auto", max_model_calls: 1 })).success
  ).toBe(true);
  const { state, image } = await sent.promise;
  const captures = tasks.filter((t) => t.observation_profile === "glance");
  expect(captures).toHaveLength(1);
  expect(captures[0]).toMatchObject({
    op: "observe",
    identity: agent_id,
    access: { principal: "player:" + agent_id, playerId: agent_id },
  });
  expect(usablePicture(image)).toBe(true);
  expect(JSON.stringify(state)).not.toMatch(
    /head_position|generation|camera|glance|rays|private|agent_demo_pip|data_base64/
  );
});
