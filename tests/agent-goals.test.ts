import { AgentEvents, type AgentChange } from "../src/agent/events.js";
import { expect, test } from "bun:test";
import {
  GoalService,
  type GoalStatus,
  goalToolSchema,
} from "../src/controller/goals.js";
import { planBehavior, behaviorSchema } from "../src/controller/behavior.js";
import { PackTaskError } from "../src/transport/pack-errors.js";
import type { GoalRun } from "../src/controller/goal-kind.js";
import { revoke, runSessions } from "../src/controller/persistent.js";
import { AgentService } from "../src/agent/service.js";
import { agentContext, type AgentContext } from "../src/agent/context.js";
import type {
  AgentObservation,
  AgentInput,
  AgentTask,
} from "../src/agent/protocol.js";
import type { Task, TaskResult } from "../src/transport/pack-bridge.js";
import type { DecisionProvider } from "../src/controller/jev.js";
const goal = { type: "follow", entity_id: "guide", distance: 3 };
function view(): AgentObservation {
  return {
    generation: "g",
    tick: 1,
    captured_at: Date.now(),
    self: {
      agent_id: "a",
      identity: "a",
      name: "A",
      generation: "g",
      lifecycle: "alive",
      player_name: "A",
      display_name: "A",
      entity_id: "a",
      position: { x: 0, y: 0, z: 0 },
      action: null,
    },
    camera: {
      eye: { x: 0, y: 1.6, z: 0 },
      yaw: 0,
      pitch: 0,
      fov: 80,
      maxDistance: 16,
    },
    blocks: [],
    visible: [
      {
        entity_id: "guide",
        type: "player",
        position: { x: 0, y: 0, z: 10 },
        bearing: 0,
        distance: 10,
      },
    ],
    inventory: { selected_slot: 0, slots: [] },
    movement: { forward: true, backward: true },
    sampling: { rays: 45, entity_limit: 32, complete: false },
  };
}
function harness(provider?: DecisionProvider, nativeEvents = false) {
  const changes = new AgentEvents();
  const ctx: AgentContext = {
    controllerKey: "caller",
    agentId: "test",
    initialized: true,
    closed: false,
    access: { role: "agent", principal: "team" },
  };
  const observation = view();
  const actions: AgentInput[] = [],
    tasks: AgentTask[] = [];
  let owner = "caller",
    delay = 5,
    generation = "g";
  // Combat evidence each registration starts with; empty means a calm world.
  const events: NonNullable<AgentObservation["protection"]>["events"] = [];
  const bridge = {
    ...(nativeEvents
      ? {
          supportsAgentEvents: true,
          agentEventVersion: (
            agent: string,
            owner: string,
            actionId?: string
          ) => changes.version(agent, owner, actionId),
          agentCombatEventVersion: (agent: string, owner: string) =>
            changes.combatVersion(agent, owner),
          waitForAgentEvent: (
            agent: string,
            owner: string,
            _generation: string,
            after: number,
            timeout: number,
            signal?: AbortSignal,
            actionId?: string
          ) => changes.wait(agent, owner, after, timeout, signal, actionId),
        }
      : {}),
    isConnected: true,
    silent: false,
    get agentGeneration() {
      return generation;
    },
    enqueueTask: async (task: Task): Promise<TaskResult> => {
      if (task.type !== "agentOp") throw new Error("unexpected");
      if (!bridge.isConnected)
        throw new PackTaskError(
          "Pack not connected",
          "not_started",
          "PACK_NOT_CONNECTED"
        );
      tasks.push(task);
      const ok = (data: unknown): TaskResult => ({
        id: task.id,
        statusCode: 0,
        statusMessage: "ok",
        data,
      });
      const fail = (message: string): TaskResult => ({
        id: task.id,
        statusCode: -1,
        statusMessage: message,
      });
      if (task.access?.principal !== "team") return fail("AGENT_ACCESS_DENIED");
      observation.self.generation = generation;
      observation.generation = generation;
      if (task.op === "release") {
        if (owner === task.owner) owner = "";
        return ok(observation.self);
      }
      if (task.op === "delegate") {
        if (owner && owner !== task.owner) return fail("CONTROL_IN_USE");
        owner = task.delegate_owner!;
        return ok(structuredClone(observation.self));
      }
      if (task.op === "protect") {
        if (owner !== task.owner) return fail("CONTROL_IN_USE");
        if (!task.protection) {
          delete observation.protection;
          return ok({});
        }
        observation.protection = {
          registration: task.protection.registration,
          player_entity_id: task.protection.player_entity_id ?? "guide",
          player_name: "Guide",
          events: structuredClone(events),
          observed_damage: 0,
          incomplete: false,
        };
        return ok(structuredClone(observation.protection));
      }
      if (task.op === "hunt") {
        if (owner !== task.owner) return fail("CONTROL_IN_USE");
        if (!task.hunt) {
          delete observation.hunt;
          return ok({});
        }
        observation.hunt = {
          registration: task.hunt.registration,
          quarry: task.hunt.players.map((name) => ({
            name,
            ...(name === "Guide" ? { entity_id: "guide" } : {}),
            state: name === "Guide" ? "hunting" : "offline",
            kills: 0,
          })),
          kills: [],
          events: [],
          observed_self_damage: 0,
          observed_quarry_damage: 0,
          hunting_from: task.hunt.hunting_from,
          incomplete: false,
        };
        return ok(structuredClone(observation.hunt));
      }
      if (task.op === "observe") {
        if (bridge.silent) return new Promise<never>(() => {});
        await Bun.sleep(delay);
        observation.tick++;
        return ok(structuredClone(observation));
      }
      if (task.input.action === "status")
        return ok(structuredClone(observation.self));
      if (owner && owner !== task.owner) return fail("CONTROL_IN_USE");
      owner = task.owner;
      actions.push(task.input);
      await Bun.sleep(delay);
      if (task.input.action === "move")
        observation.self.position!.z += task.input.forward!;
      if (task.input.action === "join" || task.input.action === "respawn") {
        observation.self.lifecycle = "alive";
        observation.self.player_name = "A";
      }
      return ok({
        ...observation.self,
        action: {
          action_id: task.input.request_id,
          action: task.input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 5,
          // Hunt behaviors make progress: a pursuit moves, a strike lands.
          evidence: task.input.guard?.hunt
            ? { strikes: 1, distance_moved: 1 }
            : {},
        },
      });
    },
  };
  const agents = new AgentService(bridge, { MCP_AGENT_MODE: "manual" });
  agents.opened(ctx);
  const service = new GoalService(agents, {}, provider);
  const call = (input: unknown, caller = ctx) =>
    agentContext.run(caller, () => service.execute(input));
  const start = (extra = {}) =>
    call({
      action: "start",
      agent: "A",
      request_id: crypto.randomUUID(),
      goal,
      ...extra,
    });
  const status = async (id: string) =>
    (await call({ action: "status", goal_id: id })).data as GoalStatus;
  const settled = async (id: string) => {
    for (let i = 0; i < 300; i++) {
      const s = await status(id);
      if (!["running", "pausing", "cancelling"].includes(s.state)) return s;
      await Bun.sleep(5);
    }
    throw new Error("did not settle");
  };
  return {
    ctx,
    agents,
    service,
    call,
    start,
    status,
    settled,
    observation,
    actions,
    tasks,
    bridge,
    owner: () => owner,
    notify: (kind: AgentChange["kind"]) =>
      changes.publish({ agent: "a", owner, kind }),
    /** An unattributed recent hit: the guardian is under pressure, not calm. */
    hurt: () =>
      events.push({
        event_id: "h",
        tick: 1,
        expires_at: Date.now() + 600000,
        victim_id: "a",
        cause: "entityAttack",
        damage: 1,
      }),
    setDelay: (ms: number) => {
      delay = ms;
    },
    /** The hunter's own hit kills the quarry. */
    killQuarry: () => {
      const q = observation.hunt!.quarry[0]!;
      q.state = "killed";
      q.kills = 1;
      observation.hunt!.kills.push({
        kill_id: "k",
        tick: 1,
        quarry_id: "guide",
        name: q.name,
        cause: "entityAttack",
      });
    },
    restart: () => {
      generation = "g2";
    },
  };
}
test("MCP goals complete using rules without model calls and retain idempotent receipts", async () => {
  let calls = 0;
  const h = harness({
    choose: async () => {
      calls++;
      throw new Error("must not run");
    },
  });
  try {
    const input = { action: "start", agent: "A", request_id: "same", goal };
    const [a, b] = await Promise.all([h.call(input), h.call(input)]);
    const id = (a.data as GoalStatus).goal_id;
    expect((b.data as GoalStatus).goal_id).toBe(id);
    // Simulate an old request while its goal is still alive.
    for (const entry of h.service["starts"].values())
      entry.settledAt = Date.now() - 600001;
    expect((await h.call(input)).data).toMatchObject({ goal_id: id });
    expect(h.tasks.filter((t) => t.op === "delegate")).toHaveLength(1);
    expect(
      (await h.call({ ...input, goal: { ...goal, distance: 4 } })).message
    ).toBe("REQUEST_ID_CONFLICT");
    const r = await h.settled(id);
    expect(r.state).toBe("completed");
    expect(r.actions).toBe(7);
    expect(r.model_calls).toBe(0);
    expect(calls).toBe(0);
    expect(h.owner()).toBe("");
    expect((await h.call(input)).data).toMatchObject({
      state: "completed",
      goal_id: id,
    });
  } finally {
    await h.service.stop();
  }
});
test("native ownership blocks direct calls; pause/update/resume release and reclaim one actor", async () => {
  const h = harness();
  h.setDelay(25);
  try {
    const a = await h.start(),
      id = (a.data as GoalStatus).goal_id;
    expect((await h.start()).message).toBe("GOAL_ALREADY_EXISTS");
    expect(
      (
        await agentContext.run(h.ctx, () =>
          h.agents.execute({ action: "turn", agent: "A", yaw: 90 })
        )
      ).message
    ).toBe("CONTROL_IN_USE");
    expect(
      (await h.call({ action: "update", goal_id: id, behavior: {} })).message
    ).toBe("PAUSE_GOAL_BEFORE_UPDATE");
    expect((await h.call({ action: "pause", goal_id: id })).data).toMatchObject(
      { state: "paused" }
    );
    expect(h.owner()).toBe("");
    const before = (await h.status(id)).actions;
    await agentContext.run(h.ctx, () =>
      h.agents.execute({ action: "turn", agent: "A", yaw: 90 })
    );
    expect(
      (
        await h.call({
          action: "update",
          goal_id: id,
          behavior: { threat_response: "retreat" },
        })
      ).success
    ).toBe(true);
    expect((await h.call({ action: "resume", goal_id: id })).success).toBe(
      true
    );
    expect((await h.settled(id)).state).toBe("completed");
    expect((await h.status(id)).actions).toBeGreaterThanOrEqual(before);
  } finally {
    await h.service.stop();
  }
});
test("goal lifetime and access are principal-scoped, independent of caller disconnect", async () => {
  const h = harness();
  h.setDelay(15);
  try {
    const id = ((await h.start()).data as GoalStatus).goal_id;
    const other = {
      ...h.ctx,
      controllerKey: "other",
      access: { role: "agent" as const, principal: "other" },
    };
    for (const action of ["status", "cancel", "pause", "resume"])
      expect((await h.call({ action, goal_id: id }, other)).message).toBe(
        "GOAL_NOT_FOUND"
      );
    expect((await h.call({ action: "list" }, other)).data).toEqual({
      goals: [],
    });
    await h.agents.closed(h.ctx);
    const reconnect = { ...h.ctx, controllerKey: "reconnect" };
    h.agents.opened(reconnect);
    expect(
      (await h.call({ action: "status", goal_id: id }, reconnect)).success
    ).toBe(true);
    expect((await h.settled(id)).state).toBe("completed");
  } finally {
    await h.service.stop();
  }
});
test("paused time and action/model limits cannot be reset by resuming", async () => {
  const h = harness({
    choose: async (_s, opts) => ({
      choice: Object.keys(opts)[0]!,
      confidence: 1,
    }),
  });
  try {
    let id = (
      (await h.start({ limits: { max_actions: 1 } })).data as GoalStatus
    ).goal_id;
    expect(await h.settled(id)).toMatchObject({ state: "limit", actions: 1 });
    id = (
      (await h.start({ decision: "jev", limits: { max_model_calls: 0 } }))
        .data as GoalStatus
    ).goal_id;
    expect(await h.settled(id)).toMatchObject({
      state: "limit",
      reason: "MODEL_CALL_LIMIT",
      model_calls: 0,
      actions: 0,
    });
    id = ((await h.start({ limits: { duration_ms: 100 } })).data as GoalStatus)
      .goal_id;
    await h.call({ action: "pause", goal_id: id });
    await Bun.sleep(120);
    expect(await h.status(id)).toMatchObject({ state: "limit" });
    expect((await h.call({ action: "resume", goal_id: id })).message).toBe(
      "GOAL_NOT_PAUSED"
    );
  } finally {
    await h.service.stop();
  }
});
test("world replacement requires planning, and cancellation is a release barrier", async () => {
  const h = harness();
  h.setDelay(20);
  try {
    const id = ((await h.start()).data as GoalStatus).goal_id;
    await h.call({ action: "pause", goal_id: id });
    h.restart();
    expect(
      (await h.call({ action: "resume", goal_id: id })).data
    ).toMatchObject({
      state: "needs_plan",
      reason: "WORLD_OR_CHARACTER_CHANGED",
    });
    const next = ((await h.start()).data as GoalStatus).goal_id;
    expect(
      (await h.call({ action: "cancel", goal_id: next })).data
    ).toMatchObject({ state: "cancelled" });
    expect(h.owner()).toBe("");
    const n = h.actions.length;
    await Bun.sleep(50);
    expect(h.actions).toHaveLength(n);
  } finally {
    await h.service.stop();
  }
});
test("schemas reject unsupported behaviors, missing IDs, and conflicting farm policy", async () => {
  const h = harness();
  try {
    expect(
      (
        await h.start({
          goal: { type: "farm", position: { x: 1, y: 0, z: 0 } },
        })
      ).success
    ).toBe(false);
    expect((await h.start({ decision: "jev" })).message).toBe(
      "JEV_NOT_CONFIGURED"
    );
    for (const extra of [
      { behavior: { avoid_water: false } },
      { behavior: { teleport: true } },
      { limits: { max_actions: 1001 } },
      { goal: { type: "command", command: "give @s diamond" } },
    ])
      expect((await h.start(extra)).success).toBe(false);
    expect(
      goalToolSchema.safeParse({ action: "start", agent: "A", goal }).success
    ).toBe(false);
    expect(h.tasks).toHaveLength(0);
  } finally {
    await h.service.stop();
  }
});
test("threat retreat interrupts and resumes primary policy; missing threat is not proof of safety", () => {
  const o = view(),
    p = { harvested: false, failures: 0, searches: 0 },
    b = { retreating: false, retreat: { ...p } };
  const behavior = behaviorSchema.parse({ threat_response: "retreat" });
  const follow = { type: "follow" as const, entity_id: "guide", distance: 3 };
  o.visible.push({
    entity_id: "husk",
    type: "husk",
    position: { x: 0, y: 0, z: 4 },
    distance: 4,
    bearing: 0,
  });
  expect(planBehavior(follow, o, p, behavior, b).phase).toBe("retreat");
  expect(
    planBehavior(follow, o, p, behavior, b).plan.candidates["retreat"]?.input
      ?.forward
  ).toBe(-1);
  o.visible.pop();
  expect(
    planBehavior(follow, o, p, behavior, b).plan.candidates["search"]
  ).toBeDefined();
  o.visible.push({
    entity_id: "husk",
    type: "husk",
    position: { x: 0, y: 0, z: 7 },
    distance: 7,
    bearing: 0,
  });
  expect(planBehavior(follow, o, p, behavior, b).phase).toBe("follow");
  const crop = { type: "farm" as const, position: { x: 0, y: 0, z: 2 } };
  o.blocks.push({
    position: crop.position,
    block: "minecraft:wheat",
    states: { growth: 7 },
    face: "Up",
    distance: 2,
  });
  expect(planBehavior(crop, o, p, behavior, b).plan.reason).toBe(
    "BLOCK_BREAKING_DISABLED"
  );
});

test("a cancelled HTTP request does not cancel accepted goal execution; failed model attempts are counted", async () => {
  const h = harness();
  try {
    const request = new AbortController();
    const caller = { ...h.ctx, signal: request.signal };
    const s = await h.call(
      { action: "start", agent: "A", request_id: "detached", goal },
      caller
    );
    request.abort();
    expect((await h.settled((s.data as GoalStatus).goal_id)).state).toBe(
      "completed"
    );
  } finally {
    await h.service.stop();
  }
  const failed = harness({
    choose: async () => {
      throw new Error("unavailable");
    },
  });
  try {
    const s = await failed.start({ decision: "jev" });
    expect(await failed.settled((s.data as GoalStatus).goal_id)).toMatchObject({
      state: "needs_plan",
      actions: 0,
      model_calls: 1,
    });
  } finally {
    await failed.service.stop();
  }
});

test("retreat priority chooses the nearest threat by character position, not eye distance", () => {
  const o = view();
  o.visible = [
    {
      entity_id: "far",
      type: "husk",
      position: { x: 0, y: 0, z: 6.1 },
      distance: 6,
      bearing: 0,
    },
    {
      entity_id: "near",
      type: "husk",
      position: { x: 0, y: 0, z: 5.9 },
      distance: 6.5,
      bearing: 0,
    },
  ];
  const p = { harvested: false, failures: 0, searches: 0 };
  const r = planBehavior(
    { type: "follow", entity_id: "guide", distance: 3 },
    o,
    p,
    behaviorSchema.parse({ threat_response: "retreat" }),
    { retreating: false, retreat: { ...p } }
  );
  expect(r.phase).toBe("retreat");
  expect(r.plan.complete).toBeUndefined();
  expect(r.plan.candidates["retreat"]).toBeDefined();
});

test("protect owns a native registration, persists while idle and clears it on pause/cancel", async () => {
  const h = harness({
    choose: async () => {
      throw new Error("unused");
    },
    evaluate: async () => {
      throw new Error("idle must not call Jev");
    },
  });
  h.observation.visible[0]!.position.z = 2;
  try {
    const created = await h.start({
      goal: { type: "protect", player_entity_id: "guide" },
      decision: "jev",
    });
    expect(created.success).toBe(true);
    const id = (created.data as GoalStatus).goal_id;
    await Bun.sleep(35);
    expect((await h.status(id)).phase).toBe("watch");
    expect(h.actions).toHaveLength(1);
    expect(h.actions[0]).toMatchObject({
      action: "behavior",
      behavior: { kind: "escort", continuous: true },
    });
    await h.call({ action: "pause", goal_id: id });
    expect((await h.status(id)).state).toBe("paused");
    expect(h.observation.protection).toBeUndefined();
    await h.call({ action: "resume", goal_id: id });
    await Bun.sleep(35);
    expect((await h.status(id)).protection?.player_entity_id).toBe("guide");
    await h.call({ action: "cancel", goal_id: id });
    expect(h.observation.protection).toBeUndefined();
    expect(h.owner()).toBe("");
  } finally {
    await h.service.stop();
    await h.agents.stop();
  }
});
test("protect policy rejects proximity retreat and preserves total duration", async () => {
  const h = harness({
    choose: async () => {
      throw new Error("unused");
    },
    evaluate: async () => {
      throw new Error("idle must not call Jev");
    },
  });
  h.observation.visible[0]!.position.z = 2;
  try {
    expect(
      (
        await h.start({
          goal: { type: "protect", player_entity_id: "guide" },
          behavior: { threat_response: "retreat" },
        })
      ).success
    ).toBe(false);
    const r = await h.start({
      goal: { type: "protect", player_entity_id: "guide" },
      limits: { duration_ms: 100 },
    });
    const end = await h.settled((r.data as GoalStatus).goal_id);
    expect(end.state).toBe("limit");
    expect(h.observation.protection).toBeUndefined();
    expect(end.model_calls).toBe(0);
  } finally {
    await h.service.stop();
    await h.agents.stop();
  }
});

test("protect defaults to Jev, rejects alternate modes and requires a batch provider before acquiring control", async () => {
  const input = {
    action: "start",
    agent: "A",
    request_id: "protect-mode",
    goal: { type: "protect", player: "Guide" },
  };
  expect(goalToolSchema.parse(input)).toMatchObject({ decision: "jev" });
  for (const decision of ["auto", "rules"])
    expect(goalToolSchema.safeParse({ ...input, decision }).success).toBe(
      false
    );
  for (const provider of [
    undefined,
    { choose: async () => ({ choice: "unused", confidence: 1 }) },
  ]) {
    const h = harness(provider);
    try {
      expect((await h.call(input)).message).toBe("JEV_NOT_CONFIGURED");
      expect(h.tasks).toHaveLength(0);
    } finally {
      await h.service.stop();
      await h.agents.stop();
    }
  }
});

test("protect asks the batch provider under pressure, but a calm escort follows by rule", async () => {
  let calls = 0;
  const h = harness({
    choose: async () => {
      throw new Error("must use batch provider");
    },
    evaluate: async (_state, questions) => {
      calls++;
      return {
        model: "test",
        inputTokens: 5,
        answers: Object.fromEntries(
          Object.entries(questions).map(([id, q]) => [
            id,
            { choice: Object.keys(q.options)[0]!, confidence: 1 },
          ])
        ),
      };
    },
  });
  try {
    const calm = await h.start({
      goal: { type: "protect", player_entity_id: "guide" },
      limits: { max_actions: 1 },
    });
    let end = await h.settled((calm.data as GoalStatus).goal_id);
    expect(calls).toBe(0);
    expect(end.model_calls).toBe(0);
    expect(end.protection?.decision_source).toBe("routine");
    expect(h.actions[0]?.behavior?.kind).toBe("escort");
    h.hurt();
    const pressed = await h.start({
      goal: { type: "protect", player_entity_id: "guide" },
      limits: { max_actions: 1 },
    });
    end = await h.settled((pressed.data as GoalStatus).goal_id);
    expect(end.decision).toBe("jev");
    expect(calls).toBe(1);
    expect(end.model_calls).toBe(1);
    expect(end.input_tokens).toBe(5);
    expect(h.actions[1]?.behavior?.kind).toBe("escort");
  } finally {
    await h.service.stop();
    await h.agents.stop();
  }
});

test("wait delivers durable protection escalation to the owning principal", async () => {
  const h = harness({
    choose: async () => {
      throw new Error("batch only");
    },
    evaluate: async (_state, questions) => ({
      inputTokens: 5,
      answers: Object.fromEntries(
        Object.entries(questions).map(([id, q]) => [
          id,
          {
            choice: id === "activity" ? Object.keys(q.options)[0]! : "reassess",
            confidence: 0,
          },
        ])
      ),
    }),
  });
  h.hurt();
  try {
    const started = await h.start({
      goal: { type: "protect", player_entity_id: "guide" },
    });
    const id = (started.data as GoalStatus).goal_id;
    expect(
      (
        await h.call(
          { action: "wait", goal_id: id, wait_ms: 0 },
          { ...h.ctx, access: { role: "agent", principal: "other" } }
        )
      ).message
    ).toBe("GOAL_NOT_FOUND");
    const r = (await h.call({ action: "wait", goal_id: id, wait_ms: 3000 }))
      .data as GoalStatus;
    expect(r.state).toBe("needs_plan");
    expect(r.reason).toBe("REASSESSMENT_EXHAUSTED");
    expect(r.protection?.escalation).toMatchObject({
      required_action: "inspect_and_replan",
      observation: { protected_player_visible: true },
    });
    expect(r.protection?.reassessments).toBe(3);
    expect(r.model_calls).toBe(3);
    expect(h.actions).toHaveLength(0);
    expect(h.owner()).toBe("");
    expect((await h.call({ action: "wait", goal_id: id })).data).toEqual(r);
  } finally {
    await h.service.stop();
    await h.agents.stop();
  }
});

test("wait timeout and request cancellation leave the goal active; goal cancellation wakes wait", async () => {
  const h = harness();
  h.observation.visible[0]!.position.z = 100;
  try {
    const id = ((await h.start()).data as GoalStatus).goal_id;
    expect(
      (
        (await h.call({ action: "wait", goal_id: id, wait_ms: 0 }))
          .data as GoalStatus
      ).state
    ).toBe("running");
    for (let i = 0; i < 100; i++)
      await h.call({ action: "wait", goal_id: id, wait_ms: 0 });
    await h.call({ action: "wait", goal_id: id, wait_ms: 1 });
    expect(h.service.waiterCount).toBe(0);
    const abort = new AbortController();
    const cancelled = h.call(
      { action: "wait", goal_id: id },
      { ...h.ctx, signal: abort.signal }
    );
    abort.abort();
    expect((await cancelled).message).toBe("REQUEST_CANCELLED");
    expect(h.service.waiterCount).toBe(0);
    const paused = Array.from({ length: 64 }, () =>
      h.call({ action: "wait", goal_id: id })
    );
    expect(h.service.waiterCount).toBe(64);
    expect((await h.call({ action: "wait", goal_id: id })).message).toBe(
      "GOAL_WAITER_CAPACITY"
    );
    await h.call({ action: "pause", goal_id: id });
    expect(
      (await Promise.all(paused)).every(
        (result) => (result.data as GoalStatus).state === "paused"
      )
    ).toBe(true);
    expect(h.service.waiterCount).toBe(0);
    await h.call({ action: "resume", goal_id: id });
    expect((await h.status(id)).state).toBe("running");
    const pending = h.call({ action: "wait", goal_id: id });
    await h.call({ action: "cancel", goal_id: id });
    expect(((await pending).data as GoalStatus).state).toBe("cancelled");
    expect(h.service.waiterCount).toBe(0);
  } finally {
    await h.service.stop();
    await h.agents.stop();
  }
});

test("larger Jev budgets retain explicit limits and reject out-of-range quotas", () => {
  const start = {
    action: "start",
    agent: "Guardian",
    request_id: "quota",
    goal: { type: "protect", player: "Ward" },
  };
  for (const value of [undefined, 0, 600, 10000]) {
    const parsed = goalToolSchema.parse({
      ...start,
      ...(value === undefined ? {} : { limits: { max_model_calls: value } }),
    });
    expect(parsed.action).toBe("start");
    if (parsed.action === "start")
      expect(parsed.limits.max_model_calls).toBe(value ?? 300);
  }
  for (const value of [-1, 10001, 1.5])
    expect(
      goalToolSchema.safeParse({ ...start, limits: { max_model_calls: value } })
        .success
    ).toBe(false);
});

function reassessing(): DecisionProvider {
  return {
    choose: async () => {
      throw new Error("batch only");
    },
    evaluate: async (_state, questions) => ({
      inputTokens: 5,
      answers: Object.fromEntries(
        Object.entries(questions).map(([id, q]) => [
          id,
          {
            choice: id === "activity" ? Object.keys(q.options)[0]! : "reassess",
            confidence: 0,
          },
        ])
      ),
    }),
  };
}
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean) {
  for (let i = 0; i < 400; i++) {
    const v = await read();
    if (done(v)) return v;
    await Bun.sleep(10);
  }
  throw new Error("condition not reached");
}

test("persistent protection recovers from escalation and re-registers by name with rejoin", async () => {
  const h = harness(reassessing());
  h.hurt();
  try {
    const id = (
      (
        await h.start({
          goal: { type: "protect", player: "Guide", persistent: true },
        })
      ).data as GoalStatus
    ).goal_id;
    const s = await until(
      () => h.status(id),
      (s) => (s.protection?.guardian?.recoveries ?? 0) >= 2
    );
    expect(s.state).toBe("running");
    expect(s.protection?.guardian?.last_reason).toBe("REASSESSMENT_EXHAUSTED");
    const registrations = h.tasks.filter(
      (t) => t.op === "protect" && t.protection
    );
    expect(registrations.length).toBeGreaterThanOrEqual(2);
    for (const t of registrations)
      expect(t.protection).toMatchObject({ player: "Guide", rejoin: true });
    await h.call({ action: "cancel", goal_id: id });
    expect((await h.status(id)).state).toBe("cancelled");
    expect(h.observation.protection).toBeUndefined();
  } finally {
    await h.service.stop();
    await h.agents.stop();
  }
});

test("persistent protection respawns a dead guardian and restocks from its chest", async () => {
  const h = harness(reassessing());
  try {
    const id = (
      (
        await h.start({
          goal: {
            type: "protect",
            player: "Guide",
            persistent: true,
            resupply: { x: 5, y: 64, z: 5 },
          },
        })
      ).data as GoalStatus
    ).goal_id;
    h.observation.self.lifecycle = "dead";
    await until(
      async () => h.actions,
      (a) => a.some((i) => i.action === "respawn")
    );
    h.observation.self.lifecycle = "alive";
    // Unarmed at start, then fresh after the respawn: two restocks.
    const s = await until(
      () => h.status(id),
      (s) =>
        (s.protection?.guardian?.respawns ?? 0) >= 1 &&
        (s.protection?.guardian?.resupplies ?? 0) >= 2
    );
    expect(s.state).toBe("running");
    const kinds = h.actions.map((i) => i.behavior?.kind ?? i.action);
    expect(kinds.slice(0, 3)).toEqual(["resupply", "respawn", "resupply"]);
    const resupply = h.actions.find((i) => i.behavior?.kind === "resupply");
    expect(resupply?.position).toEqual({ x: 5, y: 64, z: 5 });
    await h.call({ action: "cancel", goal_id: id });
  } finally {
    await h.service.stop();
    await h.agents.stop();
  }
});

test("long limits and resupply require persistent protection", () => {
  const start = {
    action: "start",
    agent: "Guardian",
    request_id: "persistent",
    goal: { type: "protect", player: "Ward" },
  };
  const long = { limits: { duration_ms: 3600000, max_actions: 50000 } };
  expect(goalToolSchema.safeParse({ ...start, ...long }).success).toBe(false);
  expect(
    goalToolSchema.safeParse({
      ...start,
      ...long,
      goal: { ...start.goal, persistent: true },
    }).success
  ).toBe(true);
  expect(
    goalToolSchema.safeParse({
      ...start,
      goal: { ...start.goal, resupply: { x: 1, y: 2, z: 3 } },
    }).success
  ).toBe(false);
  expect(
    goalToolSchema.safeParse({
      ...start,
      goal: { ...start.goal, persistent: true, hostile_radius: 20 },
    }).success
  ).toBe(false);
});

test("a persistent goal joins a suspended guardian before starting", async () => {
  const h = harness(reassessing());
  h.observation.self.lifecycle = "absent";
  h.observation.self.player_name = null;
  try {
    expect(
      (
        await h.start({
          goal: { type: "protect", player: "Guide" },
        })
      ).success
    ).toBe(false);
    const started = await h.start({
      goal: { type: "protect", player: "Guide", persistent: true },
    });
    expect(started.success).toBe(true);
    expect(h.actions[0]?.action).toBe("join");
    await h.call({
      action: "cancel",
      goal_id: (started.data as GoalStatus).goal_id,
    });
  } finally {
    await h.service.stop();
    await h.agents.stop();
  }
});

test("an armed guardian without healing restocks once, then waits out the cooldown", async () => {
  const h = harness(reassessing());
  h.observation.inventory.slots = [
    {
      slot: 0,
      type: "minecraft:iron_sword",
      count: 1,
      capability: "melee",
      fingerprint: "sword",
    },
  ];
  // Force reassessment recovery instead of waiting for the fake escort to stall.
  h.hurt();
  try {
    const id = (
      (
        await h.start({
          goal: {
            type: "protect",
            player: "Guide",
            persistent: true,
            resupply: { x: 5, y: 64, z: 5 },
          },
        })
      ).data as GoalStatus
    ).goal_id;
    const s = await until(
      () => h.status(id),
      (s) => (s.protection?.guardian?.recoveries ?? 0) >= 2
    );
    expect(s.protection?.guardian?.last_reason).toBe("REASSESSMENT_EXHAUSTED");
    expect(s.protection?.guardian?.resupplies).toBe(1);
    expect(s.protection?.guardian?.next_resupply_at).toBeGreaterThan(
      Date.now()
    );
    expect(
      h.actions.filter((i) => i.behavior?.kind === "resupply")
    ).toHaveLength(1);
    await h.call({ action: "cancel", goal_id: id });
  } finally {
    await h.service.stop();
    await h.agents.stop();
  }
});

const firstChoice: DecisionProvider = {
  choose: async () => {
    throw new Error("batch only");
  },
  evaluate: async (_state, questions) => ({
    inputTokens: 1,
    answers: Object.fromEntries(
      Object.entries(questions).map(([id, q]) => [
        id,
        { choice: Object.keys(q.options)[0]!, confidence: 1 },
      ])
    ),
  }),
};
const hunt = (extra = {}) => ({
  goal: { type: "hunt", players: ["Guide"], head_start_ms: 0, ...extra },
});
async function eventually(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

test("hunt requires a batch provider before acquiring control", async () => {
  for (const provider of [
    undefined,
    { choose: async () => ({ choice: "unused", confidence: 1 }) },
  ]) {
    const h = harness(provider);
    try {
      expect((await h.start(hunt())).message).toBe("JEV_NOT_CONFIGURED");
      expect(h.tasks).toHaveLength(0);
    } finally {
      await h.service.stop();
      await h.agents.stop();
    }
  }
});

test("hunt pursues by rule, strikes under a hunt guard in contact, and completes once the quarry is killed", async () => {
  let calls = 0;
  const h = harness({
    ...firstChoice,
    evaluate: async (state, questions, signal) => {
      calls++;
      return firstChoice.evaluate!(state, questions, signal);
    },
  });
  try {
    const started = await h.start(hunt());
    const id = (started.data as GoalStatus).goal_id;
    await eventually(() => h.actions.length > 0);
    expect(h.actions[0]).toMatchObject({
      entity_id: "guide",
      behavior: { kind: "pursue" },
      guard: { hunt: { quarry_id: "guide" } },
    });
    expect(calls).toBe(0);
    h.observation.visible[0]!.position.z = 3;
    await eventually(() =>
      h.actions.some((a) => a.behavior?.kind === "engage")
    );
    expect(calls).toBeGreaterThan(0);
    expect(
      h.actions.find((a) => a.behavior?.kind === "engage")!.guard?.hunt
    ).toMatchObject({ quarry_id: "guide" });
    h.killQuarry();
    const end = await h.settled(id);
    expect(end).toMatchObject({
      state: "completed",
      reason: "ALL_KILLED",
      hunt: { kills: 1, killed: ["Guide"] },
    });
    expect(h.tasks.some((t) => t.op === "hunt" && t.hunt === null)).toBe(true);
    expect(h.owner()).toBe("");
  } finally {
    await h.service.stop();
    await h.agents.stop();
  }
});

test("an unseen quarry is searched for by rule and the hunt waits through its head start", async () => {
  let calls = 0;
  const h = harness({
    ...firstChoice,
    evaluate: async () => {
      calls++;
      throw new Error("must not run");
    },
  });
  h.observation.visible = [];
  try {
    const started = await h.start(hunt({ head_start_ms: 150 }));
    const id = (started.data as GoalStatus).goal_id;
    await Bun.sleep(60);
    expect((await h.status(id)).phase).toBe("head_start");
    expect(h.actions).toHaveLength(0);
    await eventually(() => h.actions.length > 0);
    expect(h.actions[0]).toMatchObject({
      behavior: { kind: "search" },
      position: expect.any(Object),
    });
    expect(calls).toBe(0);
    expect((await h.call({ action: "cancel", goal_id: id })).success).toBe(
      true
    );
    expect((await h.status(id)).hunt?.searches).toBeGreaterThan(0);
  } finally {
    await h.service.stop();
    await h.agents.stop();
  }
});

for (const kind of ["damage", "threat", "action", "navigation"] as const) {
  test(`a ${kind} wake selects the next observation profile before making a bridge request`, async () => {
    const h = harness(firstChoice, true);
    try {
      const started = await h.start({
        goal: { type: "protect", player_entity_id: "guide", calm_check_ms: 0 },
      });
      expect(started.success).toBe(true);
      await eventually(() =>
        h.actions.some((action) => action.behavior?.kind === "escort")
      );
      const before = h.tasks.filter((task) => task.op === "observe").length;
      h.notify(kind);
      // A later routine wake must not hide an unobserved hit or threat.
      if (kind === "damage" || kind === "threat") h.notify("navigation");
      await eventually(
        () => h.tasks.filter((task) => task.op === "observe").length > before
      );
      const reads = h.tasks.filter((task) => task.op === "observe");
      expect(reads[before]?.observation_profile).toBe(
        kind === "damage" || kind === "threat" ? "combat" : "escort"
      );
      expect(reads.length).toBe(before + 1);
    } finally {
      await h.service.stop();
      await h.agents.stop();
    }
  });
}

for (const reason of [
  "JEV_AUTH_ERROR",
  "JEV_REQUEST_REJECTED",
  "RESULT_UNKNOWN",
]) {
  test(`persistent guardians stop on ${reason} without restarting`, async () => {
    const h = harness({
      choose: async () => {
        throw new Error("unexpected");
      },
      evaluate: async () => {
        throw new Error(reason);
      },
    });
    h.hurt();
    try {
      const start = await h.start({
        goal: { type: "protect", player: "Guide", persistent: true },
      });
      const status = await h.settled((start.data as GoalStatus).goal_id);
      expect(status).toMatchObject({
        state: "needs_plan",
        reason,
        model_calls: 1,
        model_attempts: 1,
      });
      expect(status.protection?.guardian?.recoveries).toBe(0);
    } finally {
      await h.service.stop();
      await h.agents.stop();
    }
  });
}

for (const goal of [
  { type: "protect", player: "Guide" },
  { type: "hunt", players: ["Guide"] },
]) {
  for (const [action, state] of [
    ["pause", "paused"],
    ["cancel", "cancelled"],
  ] as const)
    test(`a ${goal.type} goal is ${state} while the pack is away`, async () => {
      const h = harness(reassessing());
      try {
        const { goal_id } = (await h.start({ goal })).data as GoalStatus;
        await until(
          async () => h.tasks,
          (tasks) => tasks.some((task) => task.op === "observe")
        );
        h.bridge.isConnected = false;
        await h.call({ action, goal_id });
        expect(await h.status(goal_id)).toMatchObject({ state });
      } finally {
        await h.service.stop();
        await h.agents.stop();
      }
    });

  test(`a ${goal.type} goal whose time ends during a look has reached its limit`, async () => {
    const h = harness(reassessing());
    h.bridge.silent = true;
    try {
      for (let i = 0; i < 3; i++) {
        const { goal_id } = (
          await h.start({ goal, limits: { duration_ms: 1000 } })
        ).data as GoalStatus;
        const done = await until(
          () => h.status(goal_id),
          (s) => !["running", "pausing", "cancelling"].includes(s.state)
        );
        expect(done).toMatchObject({ state: "limit", reason: "CONTROL_LIMIT" });
      }
    } finally {
      await h.service.stop();
      await h.agents.stop();
    }
  });
}

test("a session that ends while the pack is away keeps its actions in the count", async () => {
  const status = { actions: 0, limits: { max_actions: 3 } };
  const run = {
    signal: new AbortController().signal,
    base: { actions: 0, decisions: 0, tokens: 0 },
    status: {
      ...status,
      expires_at: Date.now() + 60_000,
      reason: "RUNNING",
    },
  } as unknown as GoalRun;
  const seen: number[] = [];
  const result = await runSessions(run, {
    persistent: true,
    unavailable: "UNAVAILABLE",
    recovering: () => {},
    settling: "SETTLING",
    session: async (total) => {
      seen.push(total.actions);
      try {
        return {
          state: "needs_plan",
          reason: "SETTLING",
          actions: 2,
          decisions: 0,
          inputTokens: 0,
          elapsedMs: 0,
        };
      } finally {
        await revoke(() => Promise.reject(new Error("Pack not connected")));
      }
    },
  });
  expect(seen).toEqual([0, 2]);
  expect(result.actions).toBe(4);
});
