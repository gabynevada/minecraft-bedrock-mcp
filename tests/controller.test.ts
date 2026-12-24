import { expect, test } from "bun:test";
import {
  ReactiveController,
  type ControlTransport,
} from "../src/controller/controller.js";
import {
  JevDecisionProvider,
  type DecisionProvider,
} from "../src/controller/jev.js";
import {
  candidates,
  decisionState,
  recordAction,
  type PolicyState,
} from "../src/controller/policy.js";
import type { AgentInput, AgentObservation } from "../src/agent/protocol.js";
const follow = { type: "follow" as const, entity_id: "guide", distance: 3 };
function observation(): AgentObservation {
  return {
    generation: "g",
    tick: 20,
    captured_at: Date.now(),
    self: {
      identity: "a",
      agent_id: "a",
      generation: "g",
      lifecycle: "alive",
      player_name: "A",
      display_name: "A",
      entity_id: "a",
      action: null,
    },
    camera: {
      eye: { x: 0, y: 2, z: 0 },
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
        position: { x: 0, y: 0, z: 6 },
        distance: 6,
        bearing: 0,
      },
    ],
    inventory: { selected_slot: 0, slots: [] },
    movement: { forward: true, backward: true },
    sampling: { rays: 45, entity_limit: 32, complete: false },
  };
}
const fresh = (): PolicyState => ({
  harvested: false,
  failures: 0,
  searches: 0,
});
const choose: DecisionProvider = {
  choose: async (_s, options) => ({
    choice: Object.keys(options)[0]!,
    confidence: 1,
  }),
};
function harness(provider = choose) {
  const sent: AgentInput[] = [];
  let view = observation();
  const transport: ControlTransport = {
    observe: async () => structuredClone(view),
    act: async (input) => {
      sent.push(input);
      view.visible[0]!.distance = 2;
      return {
        ...view.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 5,
          evidence: {},
        },
      };
    },
  };
  return {
    sent,
    transport,
    controller: new ReactiveController(transport, provider),
    set: (v: AgentObservation) => {
      view = v;
    },
  };
}
test("controller executes a guarded short action then completes from observation", async () => {
  const h = harness();
  expect(await h.controller.run(follow)).toMatchObject({
    state: "completed",
    actions: 1,
    decisions: 1,
  });
  expect(h.sent[0]).toMatchObject({
    action: "move",
    duration_ms: 250,
    guard: {
      generation: "g",
      agent_id: "a",
      tick: 20,
      max_age_ticks: 40,
      safe_move: true,
    },
  });
  expect(h.sent[1]?.action).toBe("stop");
});
test("unknown options, low confidence and service failure never move", async () => {
  for (const provider of [
    { choose: async () => ({ choice: "teleport", confidence: 1 }) },
    { choose: async () => ({ choice: "approach", confidence: 0.4 }) },
    {
      choose: async () => {
        throw new Error("offline");
      },
    },
  ]) {
    const h = harness(provider);
    expect((await h.controller.run(follow)).state).toBe("needs_plan");
    expect(h.sent).toHaveLength(0);
  }
});
test("late decisions are discarded and cancellation interrupts provider", async () => {
  const h = harness({
    choose: async () => {
      await Bun.sleep(1510);
      return { choice: "approach", confidence: 1 };
    },
  });
  expect((await h.controller.run(follow)).reason).toBe("STALE_OBSERVATION");
  expect(h.sent).toHaveLength(0);
  const abort = new AbortController();
  const c = harness({
    choose: async (_s, _o, signal) => {
      abort.abort();
      expect(signal.aborted).toBe(true);
      return { choice: "approach", confidence: 1 };
    },
  });
  expect((await c.controller.run(follow, { signal: abort.signal })).state).toBe(
    "cancelled"
  );
  expect(c.sent).toHaveLength(0);
});
test("never cancels someone else's busy action, and stops after an unknown own result", async () => {
  const h = harness();
  const view = observation();
  view.self.action = {
    action_id: "other",
    action: "move",
    state: "running",
    reason: null,
    elapsed_ticks: 0,
    evidence: {},
  };
  h.set(view);
  expect((await h.controller.run(follow)).reason).toBe("CONTROL_BUSY");
  expect(h.sent).toHaveLength(0);
  let stopped = false;
  const t: ControlTransport = {
    observe: async () => observation(),
    act: async (input) => {
      if (input.action === "stop") {
        stopped = true;
        return observation().self;
      }
      throw new Error("connection lost after submit");
    },
  };
  expect((await new ReactiveController(t, choose).run(follow)).state).toBe(
    "needs_plan"
  );
  expect(stopped).toBe(true);
});
test("limits and world replacement prevent unbounded or cross-generation control", async () => {
  const h = harness();
  expect((await h.controller.run(follow, { maxActions: 1 })).state).toBe(
    "limit"
  );
  let count = 0;
  h.transport.observe = async () => {
    const o = observation();
    o.generation = ++count === 1 ? "g" : "new";
    return o;
  };
  expect((await h.controller.run(follow)).reason).toBe(
    "WORLD_OR_CHARACTER_CHANGED"
  );
  await expect(h.controller.run(follow, { maxActions: 0 })).rejects.toThrow(
    "INVALID_CONTROL_LIMITS"
  );
});
test("farming maturity and unknown visibility are hard preconditions", () => {
  const o = observation(),
    goal = { type: "farm" as const, position: { x: 1, y: 0, z: 1 } };
  o.blocks = [
    {
      position: goal.position,
      block: "minecraft:wheat",
      states: {},
      face: "Up",
      distance: 2,
    },
  ];
  expect(candidates(goal, o, fresh()).reason).toBe("UNKNOWN_CROP_MATURITY");
  o.blocks[0]!.states = { growth: 0 };
  expect(candidates(goal, o, fresh()).reason).toBe("CROP_NOT_MATURE");
  o.blocks[0]!.states = { growth: 7 };
  expect(
    candidates(goal, o, fresh()).candidates["harvest"]?.blocks?.[0]?.states
  ).toEqual({ growth: 7 });
  o.blocks = [];
  expect(candidates(goal, o, fresh()).candidates["harvest"]).toBeUndefined();
  const p = fresh();
  expect(
    recordAction(
      p,
      goal,
      { action: "mine" },
      {
        action_id: "1",
        action: "mine",
        state: "completed",
        reason: null,
        elapsed_ticks: 1,
        evidence: {
          before: '{"type":"minecraft:wheat","states":{"growth":7}}',
          after: '{"type":"minecraft:air"}',
        },
      }
    )
  ).toBe(false);
  expect(p.harvested).toBe(true);
  expect(
    recordAction(
      p,
      goal,
      { action: "place" },
      {
        action_id: "2",
        action: "place",
        state: "completed",
        reason: null,
        elapsed_ticks: 1,
        evidence: { after: '{"type":"minecraft:wheat","states":{"growth":0}}' },
      }
    )
  ).toBe(true);
});
test("model inputs resolve crop maturity and goal distances in code", () => {
  const o = observation(),
    goal = { type: "farm" as const, position: { x: 1, y: 0, z: 1 } };
  o.blocks = [
    {
      position: goal.position,
      block: "minecraft:wheat",
      states: { growth: 7 },
      face: "Up",
      distance: 2,
    },
  ];
  expect(decisionState(goal, o, fresh())).toMatchObject({
    phase: "harvest",
    wheat_visible: true,
    crop_mature: true,
    crop_in_reach: true,
  });
  o.self.position = { x: 0, y: 0, z: 0 };
  o.visible[0]!.position = { x: 0, y: 0, z: 2.9 };
  o.visible[0]!.distance = 3.3; // Eye-to-feet distance is not the goal metric.
  expect(candidates(follow, o, fresh()).complete).toBe(true);
  expect(decisionState(follow, o, fresh())).toMatchObject({
    target: { goal_distance_reached: true },
  });
});
test("no safe movement and missing threat do not fabricate completion", () => {
  const o = observation();
  o.movement.forward = false;
  expect(candidates(follow, o, fresh()).reason).toBe("NO_SAFE_STEP");
  expect(
    candidates(
      { type: "retreat", entity_types: ["husk"], distance: 6 },
      o,
      fresh()
    ).complete
  ).toBeUndefined();
});
test("Jev validates typed distributions and does not leak server errors or keys", async () => {
  const response = {
    model: "jev-test",
    usage: { input_tokens: 10 },
    answers: {
      action: {
        type: "choice",
        choice: "approach",
        confidence: 0.9,
        probabilities: { approach: 0.9, request_plan: 0.1 },
      },
    },
  };
  let request: RequestInit | undefined;
  const provider = new JevDecisionProvider({
    apiKey: "test-secret",
    fetch: (async (_url, init) => {
      request = init;
      return Response.json(response);
    }) as typeof fetch,
  });
  expect(
    await provider.choose(
      {},
      { approach: "go", request_plan: "ask" },
      new AbortController().signal
    )
  ).toMatchObject({
    choice: "approach",
    confidence: 0.9,
    inputTokens: 10,
    probabilities: { approach: 0.9, request_plan: 0.1 },
  });
  expect(request?.redirect).toBe("error");
  response.answers.action.choice = "request_plan";
  await expect(
    provider.choose(
      {},
      { approach: "go", request_plan: "ask" },
      new AbortController().signal
    )
  ).rejects.toThrow("JEV_INVALID_DECISION");
  // Exact ties are valid; the provider, not our controller, chooses the winner.
  response.answers.action.probabilities = { approach: 0.5, request_plan: 0.5 };
  response.answers.action.confidence = 0;
  expect(
    await provider.choose(
      {},
      { approach: "go", request_plan: "ask" },
      new AbortController().signal
    )
  ).toMatchObject({ choice: "request_plan", confidence: 0 });
  response.answers.action.choice = "invented";
  await expect(
    provider.choose(
      {},
      { approach: "go", request_plan: "ask" },
      new AbortController().signal
    )
  ).rejects.toThrow("JEV_INVALID_DECISION");
  const bad = new JevDecisionProvider({
    apiKey: "test-secret",
    fetch: (async () =>
      new Response("test-secret", { status: 401 })) as unknown as typeof fetch,
  });
  await expect(
    bad.choose({}, { go: "go" }, new AbortController().signal)
  ).rejects.toThrow("JEV_AUTH_ERROR");
});

test("pausing after a verified harvest preserves replant progress on resume", async () => {
  const progress = fresh(),
    abort = new AbortController(),
    o = observation();
  const goal = { type: "farm" as const, position: { x: 1, y: 0, z: 1 } };
  o.blocks = [
    {
      position: goal.position,
      block: "minecraft:wheat",
      states: { growth: 7 },
      face: "Up",
      distance: 2,
    },
  ];
  o.inventory.slots = [{ slot: 0, type: "minecraft:wheat_seeds", count: 8 }];
  const sent: string[] = [];
  const transport: ControlTransport = {
    observe: async () => structuredClone(o),
    act: async (input) => {
      sent.push(input.action);
      if (input.action === "mine") {
        abort.abort();
        o.blocks = [
          {
            position: { x: 1, y: -1, z: 1 },
            block: "minecraft:farmland",
            states: {},
            face: "Up",
            distance: 2,
          },
        ];
      }
      return {
        ...o.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 1,
          evidence:
            input.action === "mine"
              ? {
                  before: '{"type":"minecraft:wheat","states":{"growth":7}}',
                  after: '{"type":"minecraft:air"}',
                }
              : input.action === "place"
                ? { after: '{"type":"minecraft:wheat","states":{"growth":0}}' }
                : {},
        },
      };
    },
  };
  expect(
    (
      await new ReactiveController(transport, choose).run(goal, {
        progress,
        signal: abort.signal,
      })
    ).state
  ).toBe("cancelled");
  expect(progress.harvested).toBe(true);
  expect(
    (await new ReactiveController(transport, choose).run(goal, { progress }))
      .reason
  ).toBe("VERIFIED_PLANTING");
  expect(sent.filter((s) => s !== "stop")).toEqual(["mine", "place"]);
});

test("cancel during an unknown mutation outcome requires planning, never resumable progress", async () => {
  const abort = new AbortController();
  const transport: ControlTransport = {
    observe: async () => observation(),
    act: async (input) => {
      if (input.action !== "stop") {
        abort.abort();
        throw new Error("receipt lost");
      }
      return observation().self;
    },
  };
  expect(
    await new ReactiveController(transport, choose).run(follow, {
      signal: abort.signal,
    })
  ).toMatchObject({ state: "needs_plan", reason: "RESULT_UNKNOWN" });
});

test("block evidence of null counts as no evidence", () => {
  const state = fresh();
  for (const before of [null, "null"])
    expect(
      recordAction(
        state,
        { type: "farm", position: { x: 1, y: 0, z: 1 } },
        { action: "mine" },
        {
          action_id: "1",
          action: "mine",
          state: "completed",
          reason: null,
          elapsed_ticks: 1,
          evidence: { before, after: "null" },
        }
      )
    ).toBe(false);
  expect(state.harvested).toBe(false);
});
