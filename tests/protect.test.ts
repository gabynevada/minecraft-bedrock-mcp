import { expect, test, spyOn } from "bun:test";
import { ShieldFollowup } from "../src/controller/shield-followup.js";
import { Tactics, type TacticalProgress } from "../src/controller/tactical.js";
import type { ControlTransport } from "../src/controller/controller.js";
import {
  protectGoalSchema,
  protectPlan,
  resolveProtect,
  refreshProtectOption,
} from "../src/controller/protect-policy.js";
import { ProtectController } from "../src/controller/protect-controller.js";
import {
  JevDecisionProvider,
  type DecisionBatch,
} from "../src/controller/jev.js";
import type {
  AgentObservation,
  AgentInput,
  AgentSnapshot,
} from "../src/agent/protocol.js";
// Fixed 10-block leash: the geometry below predates the default of 20.
const goal = protectGoalSchema.parse({
  type: "protect",
  player_entity_id: "ward",
  defensive_movement: true,
  max_chase_distance: 10,
});
function view(): AgentObservation {
  return {
    generation: "g",
    tick: 1,
    captured_at: Date.now(),
    self: {
      identity: "a",
      agent_id: "a",
      generation: "g",
      lifecycle: "alive",
      player_name: "Guardian",
      display_name: "Guardian",
      entity_id: "a",
      position: { x: 0, y: 0, z: 0 },
      health: 20,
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
        entity_id: "ward",
        name: "Ward",
        type: "player",
        position: { x: 0, y: 0, z: 3 },
        distance: 3,
        bearing: 0,
      },
      {
        entity_id: "enemy",
        type: "wolf",
        position: { x: 1, y: 0, z: 2 },
        distance: 2,
        bearing: -20,
      },
    ],
    inventory: {
      selected_slot: 0,
      slots: [
        {
          slot: 0,
          type: "minecraft:iron_sword",
          count: 1,
          capability: "melee",
          fingerprint: "sword",
        },
        {
          slot: 1,
          type: "minecraft:bow",
          count: 1,
          capability: "bow",
          fingerprint: "bow",
        },
        { slot: 2, type: "minecraft:arrow", count: 10, fingerprint: "arrow" },
        {
          slot: 3,
          type: "minecraft:potion",
          count: 1,
          capability: "healing",
          fingerprint: "healing",
          potion: { effect: "minecraft:healing", delivery: "Consume" },
        },
      ],
    },
    movement: { forward: true, backward: true, left: true, right: true },
    sampling: { rays: 45, entity_limit: 32, complete: false },
    protection: {
      registration: "r",
      player_entity_id: "ward",
      player_name: "Ward",
      observed_damage: 0,
      incomplete: false,
      events: [],
    },
  };
}
function damage(v: AgentObservation) {
  v.protection!.events.push({
    event_id: "e",
    tick: 1,
    expires_at: Date.now() + 10000,
    victim_id: "ward",
    attacker_id: "enemy",
    cause: "entityAttack",
    damage: 2,
  });
  v.protection!.observed_damage = 2;
}

test("shield defense requires equipped shield and a fresh witnessed threat to self", () => {
  const v = view();
  damage(v);
  v.inventory.shield_equipped = true;
  expect(protectPlan(goal, v).branches["defend"]?.["shield"]).toBeUndefined();
  v.protection!.events[0]!.victim_id = "a";
  const option = protectPlan(goal, v).branches["defend"]!["shield"]!;
  expect(option.input).toMatchObject({
    entity_id: "enemy",
    behavior: { kind: "brace" },
  });
  expect(option.evidence).toBeUndefined();
  v.inventory.shield_equipped = false;
  expect(protectPlan(goal, v).branches["defend"]?.["shield"]).toBeUndefined();
  v.inventory.shield_equipped = true;
  v.tick += 41;
  expect(protectPlan(goal, v).branches["defend"]?.["shield"]).toBeUndefined();
});

test("golden apples recover health at full hunger without repeating active regeneration", () => {
  const v = view();
  v.self.health = 8;
  v.hunger = 20;
  v.inventory.slots = [
    {
      slot: 0,
      type: "minecraft:golden_apple",
      capability: "regeneration",
      count: 2,
      fingerprint: "apple",
    },
  ];
  expect(
    protectPlan(goal, v).branches["recover"]!["slot_0"]?.description
  ).toContain("not an instant health potion");
  v.effects = [{ id: "minecraft:regeneration", amplifier: 1, duration: 80 }];
  expect(protectPlan(goal, v).branches["recover"]).toBeUndefined();
  v.effects[0]!.duration = 0;
  expect(protectPlan(goal, v).branches["recover"]).toBeDefined();
});

test("combat facts distinguish distant pursuit, current ward damage and unknown enemy health", () => {
  const v = view();
  damage(v);
  v.visible[1]!.position = { x: 4, y: 0, z: 12 };
  const state = protectPlan(goal, v).state as {
    confirmed_attackers: {
      tactics: Record<string, unknown>;
      recent_ward_damage: number;
    }[];
  };
  expect(state.confirmed_attackers[0]!.tactics).toMatchObject({
    melee_requires_approach: true,
    approach_band: "far",
    target_health_known: false,
    target_motion: "unknown",
    bow_charge_ticks: 20,
  });
  expect(state.confirmed_attackers[0]!.recent_ward_damage).toBeGreaterThan(0);
});
/** An unattributed hit on the protector, such as knockback from an unseen mob. */
function hurt(v: AgentObservation) {
  v.protection!.events.push({
    event_id: "h",
    tick: 1,
    expires_at: Date.now() + 10000,
    victim_id: "a",
    cause: "entityAttack",
    damage: 2,
  });
}
function modelResponse(p: ReturnType<typeof protectPlan>): DecisionBatch {
  return {
    inputTokens: 0,
    answers: Object.fromEntries(
      Object.entries(p.questions).map(([id, q]) => [
        id,
        { choice: Object.keys(q.options)[0]!, confidence: 1 },
      ])
    ),
  };
}
test("protect contract binds exactly one player and validates chase limits", () => {
  expect(protectGoalSchema.safeParse({ type: "protect" }).success).toBe(false);
  expect(
    protectGoalSchema.safeParse({
      type: "protect",
      player: "Ward",
      player_entity_id: "id",
    }).success
  ).toBe(false);
  expect(
    protectGoalSchema.safeParse({
      type: "protect",
      player: "Ward",
      follow_distance: 7,
      max_chase_distance: 3,
    }).success
  ).toBe(false);
  expect(goal.allow_player_retaliation).toBe(true);
  const defaults = protectGoalSchema.parse({ type: "protect", player: "W" });
  expect(defaults.max_chase_distance).toBe(20);
  expect(
    protectGoalSchema.safeParse({
      type: "protect",
      player: "W",
      max_chase_distance: 33,
    }).success
  ).toBe(false);
});
test("mob type and proximity never authorize retaliation; actual neutral aggression does", () => {
  const v = view();
  v.visible[1]!.type = "zombie";
  expect(Object.keys(protectPlan(goal, v).branches)).toEqual(["escort"]);
  v.visible[1]!.type = "wolf";
  damage(v);
  const plan = protectPlan(goal, v);
  const chosen = resolveProtect(plan, modelResponse(plan));
  expect(chosen.input?.behavior?.kind).toBe("engage");
  expect(chosen.item?.type).toBe("minecraft:iron_sword");
  expect(chosen.evidence?.event_id).toBe("e");
});
test("expired, unattributed and unrelated damage never authorizes an attacker", () => {
  for (const kind of ["expired", "unknown", "unrelated"]) {
    const v = view();
    damage(v);
    if (kind === "expired") v.protection!.events[0]!.expires_at = 0;
    else if (kind === "unknown") delete v.protection!.events[0]!.attacker_id;
    else v.protection!.events[0]!.victim_id = "someone_else";
    expect(Object.keys(protectPlan(goal, v).branches)).toEqual(["escort"]);
  }
});
test("player retaliation is on by default and can be disabled; own player is excluded", () => {
  const v = view();
  damage(v);
  v.visible[1]!.type = "player";
  expect(goal.allow_player_retaliation).toBe(true);
  expect(Object.keys(protectPlan(goal, v).branches)).toContain("attacker_0");
  expect(
    Object.keys(
      protectPlan({ ...goal, allow_player_retaliation: false }, v).branches
    )
  ).toEqual(["escort"]);
  expect(
    Object.keys(
      protectPlan({ ...goal, allow_player_retaliation: true }, v).branches
    )
  ).toContain("attacker_0");
  v.protection!.events[0]!.attacker_id = "ward";
  expect(
    Object.keys(
      protectPlan({ ...goal, allow_player_retaliation: true }, v).branches
    )
  ).toEqual(["escort"]);
});
test("ranged choices bind real bow and ammo; unavailable items are not invented", () => {
  const v = view();
  damage(v);
  v.visible[1]!.position.z = 7;
  v.visible[1]!.position.x = 4;
  const p = protectPlan(goal, v);
  expect(p.branches["attacker_0"]?.["bow_1"]?.input?.behavior?.style).toBe(
    "bow"
  );
  v.inventory.slots = v.inventory.slots.filter(
    (i) => i.type !== "minecraft:arrow"
  );
  expect(
    protectPlan(goal, v).branches["attacker_0"]?.["bow_1"]
  ).toBeUndefined();
});
test("critical health lets Jev choose offense, recovery or escape using real inventory", () => {
  const v = view();
  damage(v);
  v.self.health = 5;
  v.visible[0]!.health = 2;
  v.visible[1]!.health = 3;
  const p = protectPlan(goal, v);
  expect(p.state).toMatchObject({
    critical_health: true,
    positioning: { combat_permitted: true },
  });
  expect(Object.keys(p.questions["activity"]!.options)).toEqual([
    "recover",
    "attacker_0",
    "escape",
  ]);
  for (const activity of ["recover", "attacker_0", "escape"]) {
    const response = modelResponse(p);
    response.answers["activity"] = { choice: activity, confidence: 1 };
    expect(resolveProtect(p, response).phase).toBe(
      activity === "attacker_0" ? "engage" : activity
    );
  }
  // Unknown potions do not become healing; a trapped guardian can still fight.
  delete v.inventory.slots[3]!.capability;
  expect(protectPlan(goal, v).branches["recover"]).toBeUndefined();
  v.movement = { forward: false, backward: false, left: false, right: false };
  const trapped = protectPlan(goal, v);
  expect(trapped.reason).toBeUndefined();
  expect(Object.keys(trapped.questions["activity"]!.options)).toEqual([
    "attacker_0",
  ]);
  expect(resolveProtect(trapped, modelResponse(trapped)).phase).toBe("engage");
  // A recent unattributed hit with no way to heal, move or fight escalates.
  v.protection!.events = [];
  hurt(v);
  expect(protectPlan(goal, v).reason).toBe("PROTECTOR_HEALTH_LOW");
  // With nothing happening at all, the guardian rests instead.
  v.protection!.events = [];
  const resting = protectPlan(goal, v);
  expect(resting.reason).toBeUndefined();
  expect(resting.routine).toBeNull();
});
test("low health does not relax aggression, visibility, item or pursuit checks", () => {
  const v = view();
  damage(v);
  const selected = protectPlan(goal, v).branches["attacker_0"]!["melee_0"]!;
  v.self.health = 0.5;
  expect(refreshProtectOption(protectPlan(goal, v), selected)?.phase).toBe(
    "engage"
  );
  // Beyond the leash, an attacker out of strike reach cannot be pursued.
  v.visible[0]!.position.z = goal.max_chase_distance + 1;
  v.visible[1]!.position.z = -5;
  expect(refreshProtectOption(protectPlan(goal, v), selected)).toBeUndefined();
  v.visible[0]!.position.z = 3;
  v.visible[1]!.position.z = 2;
  v.protection!.events[0]!.expires_at = Date.now() - 1;
  expect(refreshProtectOption(protectPlan(goal, v), selected)).toBeUndefined();
  v.protection!.events[0]!.expires_at = Date.now() + 10000;
  v.inventory.slots = [];
  expect(refreshProtectOption(protectPlan(goal, v), selected)).toBeUndefined();
  v.inventory = view().inventory;
  v.visible.pop();
  expect(refreshProtectOption(protectPlan(goal, v), selected)).toBeUndefined();
});
test("noncritical recovery permits Jev to keep watch, while combat and critical health exclude idle", () => {
  const v = view();
  v.self.health = 15.72;
  let plan = protectPlan(goal, v);
  expect(Object.keys(plan.questions["activity"]!.options)).toEqual([
    "recover",
    "escort",
  ]);
  const batch = modelResponse(plan);
  batch.answers["activity"] = { choice: "escort", confidence: 1 };
  expect(resolveProtect(plan, batch).phase).toBe("watch");
  damage(v);
  plan = protectPlan(goal, v);
  expect(plan.questions["activity"]!.options["escort"]).toBeUndefined();
  v.self.health = 5;
  expect(
    Object.keys(protectPlan(goal, v).questions["activity"]!.options)
  ).toEqual(["recover", "attacker_0", "escape"]);
});
test("ambiguous permitted choices execute but incompatible choices and abstention stop", () => {
  const v = view();
  damage(v);
  const p = protectPlan(goal, v),
    r = modelResponse(p);
  r.answers["escape"]!.confidence = 0;
  expect(resolveProtect(p, r).phase).toBe("engage");
  r.answers["attacker_0"]!.confidence = 0.2;
  r.answers["activity"]!.confidence = 0;
  expect(resolveProtect(p, r).phase).toBe("engage");
  r.answers["attacker_0"] = { choice: "reassess", confidence: 0.1 };
  expect(() => resolveProtect(p, r)).toThrow("REASSESS_REQUESTED");
  r.answers["attacker_0"] = { choice: "invented", confidence: 1 };
  expect(() => resolveProtect(p, r)).toThrow("INVALID_DECISION");
  r.answers["activity"] = { choice: "escort", confidence: 1 };
  r.answers["escort"] = { choice: "watch", confidence: 1 };
  expect(() => resolveProtect(p, r)).toThrow("INVALID_DECISION");
});
test("batched Jev sends one shared state and validates all question answers", async () => {
  let calls = 0;
  const provider = new JevDecisionProvider({
    apiKey: "test",
    fetch: (async (_url, init) => {
      calls++;
      if (typeof init?.body !== "string")
        throw new Error("Expected JSON request body");
      const body = JSON.parse(init.body) as {
        questions: Record<string, { criteria: Record<string, string> }>;
      };
      expect(Object.keys(body.questions)).toEqual(["activity", "weapon"]);
      return new Response(
        JSON.stringify({
          model: "jev-test",
          usage: { input_tokens: 42 },
          answers: Object.fromEntries(
            Object.entries(body.questions).map(([k, q]) => [
              k,
              {
                type: "choice",
                choice: Object.keys(q.criteria)[0],
                confidence: 0.9,
                probabilities: Object.fromEntries(
                  Object.keys(q.criteria).map((key, i) => [
                    key,
                    i === 0 ? 1 : 0,
                  ])
                ),
              },
            ])
          ),
        })
      );
    }) as typeof fetch,
  });
  const r = await provider.evaluate(
    { health: 20 },
    {
      activity: {
        instructions: "Choose activity",
        options: { engage: "Engage" },
      },
      weapon: {
        instructions: "Assuming engage, choose item",
        options: { sword: "Sword", bow: "Bow" },
      },
    },
    new AbortController().signal
  );
  expect(calls).toBe(1);
  expect(r.inputTokens).toBe(42);
  expect(r.answers["weapon"]?.choice).toBe("sword");
});
test("protect idle is persistent, bounded, cancellable, and makes no model calls", async () => {
  const abort = new AbortController();
  let calls = 0,
    acts = 0;
  const v = view();
  setTimeout(() => abort.abort(), 20);
  const r = await new ProtectController({
    observe: async () => v,
    act: async () => {
      acts++;
      return v.self;
    },
  }).run(goal, v.protection!, {
    signal: abort.signal,
    maxActions: 10,
    expiresAt: Date.now() + 1000,
    generation: "g",
    progress: { phase: "starting", observed_damage: 0, questions: 0 },
    evaluate: async () => {
      calls++;
      throw new Error("unexpected");
    },
    onProgress: () => {},
  });
  expect(r.state).toBe("cancelled");
  expect(calls).toBe(0);
  expect(acts).toBe(0);
});
test("protect executes item and evidence guards, groups equip and attack, and refuses uncertain receipts", async () => {
  const v = view();
  damage(v);
  v.inventory.selected_slot = 2;
  const sent: AgentInput[] = [];
  const act = async (input: AgentInput): Promise<AgentSnapshot> => {
    sent.push(input);
    if (input.action === "equip") v.inventory.selected_slot = 0;
    return {
      ...v.self,
      action: {
        action_id: input.request_id!,
        action: input.action,
        state: "completed",
        reason: null,
        elapsed_ticks: 2,
        evidence: {},
      },
    };
  };
  const opts = {
    signal: new AbortController().signal,
    maxActions: 1,
    expiresAt: Date.now() + 1000,
    generation: "g",
    progress: { phase: "starting", observed_damage: 0, questions: 0 },
    evaluate: async () => modelResponse(protectPlan(goal, v)),
    onProgress: () => {},
  };
  const r = await new ProtectController({
    observe: async () => structuredClone(v),
    act,
  }).run(goal, v.protection!, opts);
  expect(r.actions).toBe(1);
  expect(sent.map((i) => i.action)).toEqual(["behavior"]);
  expect(sent[0]?.guard?.defense?.event_id).toBe("e");
  expect(sent[0]?.guard?.item?.fingerprint).toBe("sword");
  const unknown = await new ProtectController({
    observe: async () => v,
    act: async () => {
      throw new Error("lost receipt");
    },
  }).run(goal, v.protection!, opts);
  expect(unknown.reason).toBe("RESULT_UNKNOWN");
});

test("Jev can choose either available melee or ranged gear in melee range", () => {
  const v = view();
  damage(v);
  const p = protectPlan(goal, v);
  expect(p.branches["attacker_0"]?.["melee_0"]?.item?.capability).toBe("melee");
  expect(p.branches["attacker_0"]?.["bow_1"]?.item?.capability).toBe("bow");
});
test("equivalent inventory items collapse to one choice without discarding real tradeoffs", () => {
  const v = view();
  v.self.health = 5;
  v.inventory.slots.push({ ...v.inventory.slots[3]!, slot: 4 });
  expect(Object.keys(protectPlan(goal, v).branches["recover"]!)).toEqual([
    "slot_3",
  ]);
  v.inventory.slots[4]!.potion = {
    effect: "minecraft:strong_healing",
    delivery: "Consume",
  };
  expect(Object.keys(protectPlan(goal, v).branches["recover"]!)).toHaveLength(
    2
  );
});

for (const fault of ["JEV_UNAVAILABLE", "INVALID_DECISION"]) {
  test(`protect retries ${fault} with fresh observations and never substitutes an action`, async () => {
    const v = view();
    damage(v);
    let attempts = 0,
      observations = 0;
    const sent: AgentInput[] = [];
    const progress: import("../src/controller/protect-controller.js").ProtectProgress =
      { phase: "starting", observed_damage: 0, questions: 0 };
    const result = await new ProtectController({
      observe: async () => {
        observations++;
        return v;
      },
      act: async (input) => {
        sent.push(input);
        return v.self;
      },
    }).run(goal, v.protection!, {
      signal: new AbortController().signal,
      maxActions: 2,
      expiresAt: Date.now() + 3000,
      generation: "g",
      progress,
      evaluate: async () => {
        attempts++;
        throw new Error(fault);
      },
      onProgress: () => {},
    });
    expect(attempts).toBe(3);
    expect(observations).toBe(3);
    expect(sent).toHaveLength(0);
    expect(result.actions).toBe(0);
    expect(result.reason).toBe(fault);
    expect(progress.decision_failures).toBe(3);
    expect(progress.coverage).toBe("impaired");
    expect(progress.decision_error).toBe(fault);
  });
}
test("housekeeping completion cannot conceal repeated ineffective engagements", async () => {
  const v = view();
  damage(v);
  const r = await new ProtectController({
    observe: async () => v,
    act: async (input) => ({
      ...v.self,
      action: {
        action_id: input.request_id!,
        action: input.action,
        state: "completed",
        reason: null,
        elapsed_ticks: 70,
        evidence: { strikes: 0, distance_moved: 0 },
      },
    }),
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 10,
    expiresAt: Date.now() + 3000,
    generation: "g",
    progress: { phase: "starting", observed_damage: 0, questions: 0 },
    evaluate: async () => modelResponse(protectPlan(goal, v)),
    onProgress: () => {},
  });
  expect(r.reason).toBe("NO_BEHAVIOR_PROGRESS");
  expect(r.actions).toBe(3);
});

test("ambiguous model preference executes a guarded bundle once and retains uncertainty", async () => {
  const v = view();
  damage(v);
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  const r = await new ProtectController({
    observe: async () => v,
    act: async (input) => {
      expect(input).toMatchObject({
        action: "behavior",
        entity_id: "enemy",
        behavior: { kind: "engage", style: "bow", registration: "r" },
        guard: {
          generation: "g",
          agent_id: "a",
          tick: 1,
          item: { slot: 1, fingerprint: "bow" },
          defense: { registration: "r", event_id: "e", attacker_id: "enemy" },
        },
      });
      return {
        ...v.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 10,
          evidence: { shots_released: 1 },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 1,
    expiresAt: Date.now() + 2000,
    generation: "g",
    progress,
    evaluate: async () => {
      const b = modelResponse(protectPlan(goal, v));
      b.model = "test";
      b.inputTokens = 42;
      b.answers["activity"]!.confidence = 0.2;
      b.answers["attacker_0"] = {
        choice: "bow_1",
        confidence: 0.23,
        probabilities: { bow_1: 0.6, melee_0: 0.4, reassess: 0 },
      };
      return b;
    },
    onProgress: () => {},
  });
  expect(r.inputTokens).toBe(42);
  expect(progress.questions).toBeGreaterThan(0);
  expect(progress.decision_error).toBeUndefined();
  expect(progress.decision?.action).toEqual({
    choice: "bow_1",
    confidence: 0.23,
    probabilities: { bow_1: 0.6, melee_0: 0.4, reassess: 0 },
  });
  expect(progress.selected_item).toBe("minecraft:bow");
  expect(progress.shots_released).toBe(1);
  expect(r.actions).toBe(1);
});
test("repeated Jev reassessment escalates with observed context and no substituted action", async () => {
  const v = view();
  damage(v);
  let attempts = 0,
    actions = 0,
    observations = 0;
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  const r = await new ProtectController({
    observe: async () => {
      observations++;
      return v;
    },
    act: async () => {
      actions++;
      return v.self;
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 10,
    expiresAt: Date.now() + 2000,
    generation: "g",
    progress,
    evaluate: async () => {
      attempts++;
      const batch = modelResponse(protectPlan(goal, v));
      batch.answers["attacker_0"] = { choice: "reassess", confidence: 0 };
      return batch;
    },
    onProgress: () => {},
  });
  expect(r.state).toBe("needs_plan");
  expect(r.reason).toBe("REASSESSMENT_EXHAUSTED");
  expect(attempts).toBe(3);
  expect(observations).toBe(3);
  expect(progress.reassessments).toBe(3);
  expect(progress.coverage).toBe("impaired");
  expect(progress.escalation).toMatchObject({
    reason: "REASSESSMENT_EXHAUSTED",
    required_action: "inspect_and_replan",
    observation: {
      health: 20,
      protected_player_visible: true,
      observed_damage: 2,
    },
  });
  expect(actions).toBe(0);
});
for (const confidence of [NaN, Infinity, -0.1, 1.1]) {
  test(`invalid confidence ${confidence} still fails closed`, () => {
    const v = view();
    damage(v);
    const plan = protectPlan(goal, v),
      batch = modelResponse(plan);
    batch.answers["attacker_0"]!.confidence = confidence;
    expect(() => resolveProtect(plan, batch)).toThrow("INVALID_DECISION");
  });
}
test("model-call limits do not silently turn into fallback requests", async () => {
  const v = view();
  damage(v);
  let acted = false;
  const r = await new ProtectController({
    observe: async () => v,
    act: async () => {
      acted = true;
      return v.self;
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 10,
    expiresAt: Date.now() + 2000,
    generation: "g",
    progress: { phase: "starting", observed_damage: 0, questions: 0 },
    evaluate: async () => {
      throw new Error("MODEL_CALL_LIMIT");
    },
    onProgress: () => {},
  });
  expect(r.state).toBe("limit");
  expect(r.reason).toBe("MODEL_CALL_LIMIT");
  expect(acted).toBe(false);
});

test("retry executes only Jev's eventual choice and supplies recent outcome feedback", async () => {
  const v = view();
  damage(v);
  let attempts = 0;
  const sent: AgentInput[] = [];
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    {
      phase: "starting",
      observed_damage: 0,
      questions: 0,
      last_action: { action: "behavior", reason: "TARGET_NOT_AIMED" },
    };
  const r = await new ProtectController({
    observe: async () => v,
    act: async (input) => {
      sent.push(input);
      return {
        ...v.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 25,
          evidence: { shots_released: 1 },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 1,
    expiresAt: Date.now() + 3000,
    generation: "g",
    progress,
    evaluate: async (state) => {
      attempts++;
      expect(state).toMatchObject({
        observation: {
          protector_position: { x: 0, y: 0, z: 0 },
          selected_slot: 0,
        },
        feedback: { last_action: { reason: "TARGET_NOT_AIMED" } },
      });
      if (attempts === 1) throw new Error("JEV_UNAVAILABLE");
      expect(state).toMatchObject({
        feedback: { decision_error: "JEV_UNAVAILABLE" },
      });
      const b = modelResponse(protectPlan(goal, v));
      b.answers["attacker_0"] = { choice: "bow_1", confidence: 1 };
      return b;
    },
    onProgress: () => {},
  });
  expect(attempts).toBe(2);
  expect(r.actions).toBe(1);
  expect(sent[0]?.behavior?.style).toBe("bow");
  expect(sent[0]?.guard?.item?.fingerprint).toBe("bow");
  expect(progress.decision_source).toBe("jev");
  expect(progress.decision_error).toBeUndefined();
  expect(progress.decision_failures).toBe(1);
});
test("cancelling during Jev backoff sends no action or further model request", async () => {
  const v = view();
  damage(v);
  const abort = new AbortController();
  let attempts = 0;
  const r = await new ProtectController({
    observe: async () => v,
    act: async () => {
      throw new Error("must not act");
    },
  }).run(goal, v.protection!, {
    signal: abort.signal,
    maxActions: 2,
    expiresAt: Date.now() + 2000,
    generation: "g",
    progress: { phase: "starting", observed_damage: 0, questions: 0 },
    evaluate: async () => {
      attempts++;
      setTimeout(() => abort.abort(), 20);
      throw new Error("JEV_UNAVAILABLE");
    },
    onProgress: () => {},
  });
  expect(attempts).toBe(1);
  expect(r.actions).toBe(0);
  expect(r.state).toBe("cancelled");
});

test("Jev can choose a guarded reposition-and-bow bundle when another player obstructs the lane", () => {
  const v = view();
  damage(v);
  v.visible[0]!.position = { x: 0, y: 0, z: 3 };
  v.visible[1]!.position = { x: 0, y: 0, z: 7 };
  const p = protectPlan(goal, v);
  expect(p.branches["attacker_0"]?.["bow_1"]?.input?.behavior?.style).toBe(
    "bow"
  );
  expect(p.branches["attacker_0"]?.["bow_1"]?.description).toContain(
    "clear firing lane now=false"
  );
  expect(p.state).toMatchObject({
    confirmed_attackers: [{ entity_id: "enemy", clear_firing_lane: false }],
  });
});

test("reassessment reobserves outcomes and executes only Jev's eventual bundle", async () => {
  const v = view();
  damage(v);
  let attempts = 0,
    observations = 0;
  const sent: AgentInput[] = [];
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  const r = await new ProtectController({
    observe: async () => {
      observations++;
      v.self.health = observations === 1 ? 20 : 18;
      return v;
    },
    act: async (input) => {
      sent.push(input);
      return {
        ...v.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 20,
          evidence: { shots_released: 1 },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 1,
    expiresAt: Date.now() + 3000,
    generation: "g",
    progress,
    evaluate: async (state) => {
      attempts++;
      const batch = modelResponse(protectPlan(goal, v));
      if (attempts === 1)
        batch.answers["attacker_0"] = { choice: "reassess", confidence: 0 };
      else {
        expect(state).toMatchObject({
          observation: { health: 18 },
          feedback: {
            reassessment: { attempts: 1 },
            observed_changes: { protector_health_delta: -2 },
          },
        });
        batch.answers["attacker_0"] = { choice: "bow_1", confidence: 0.2 };
      }
      return batch;
    },
    onProgress: () => {},
  });
  expect(attempts).toBe(2);
  // The eventual quick decision acts on its own observation, no reobserve.
  expect(observations).toBe(2);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.behavior?.style).toBe("bow");
  expect(progress.last_behavior?.evidence).toMatchObject({ shots_released: 1 });
  expect(progress.reassessment).toBeUndefined();
  expect(progress.escalation).toBeUndefined();
  expect(r.actions).toBe(1);
});

test("reassessment deadline rejects a late choice without acting", async () => {
  const v = view();
  damage(v);
  let attempts = 0,
    actions = 0;
  const r = await new ProtectController({
    observe: async () => v,
    act: async () => {
      actions++;
      return v.self;
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 2,
    expiresAt: Date.now() + 4500,
    generation: "g",
    progress: { phase: "starting", observed_damage: 0, questions: 0 },
    evaluate: async () => {
      const b = modelResponse(protectPlan(goal, v));
      if (++attempts === 1)
        b.answers["attacker_0"] = { choice: "reassess", confidence: 0 };
      else await Bun.sleep(2500);
      return b;
    },
    onProgress: () => {},
  });
  expect(r.reason).toBe("REASSESSMENT_EXHAUSTED");
  expect(actions).toBe(0);
  expect(attempts).toBe(2);
});

test("cancellation during reassessment stops retries without escalation", async () => {
  const v = view();
  damage(v);
  const abort = new AbortController();
  let attempts = 0;
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  const r = await new ProtectController({
    observe: async () => v,
    act: async () => {
      throw new Error("must not act");
    },
  }).run(goal, v.protection!, {
    signal: abort.signal,
    maxActions: 2,
    expiresAt: Date.now() + 3000,
    generation: "g",
    progress,
    evaluate: async () => {
      attempts++;
      const b = modelResponse(protectPlan(goal, v));
      b.answers["attacker_0"] = { choice: "reassess", confidence: 0 };
      return b;
    },
    onProgress: (p) => {
      if (p.phase === "reassessing") abort.abort();
    },
  });
  expect(r.state).toBe("cancelled");
  expect(attempts).toBe(1);
  expect(progress.escalation).toBeUndefined();
});

test("bridge search lets native tracking reacquire without issuing stale turns", async () => {
  const v = view();
  const abort = new AbortController();
  let observations = 0;
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  const r = await new ProtectController({
    observe: async () => {
      observations++;
      const o = structuredClone(v);
      if (observations === 1)
        o.visible = o.visible.filter((e) => e.entity_id !== "ward");
      o.protection!.tracking = {
        state: observations === 1 ? "searching" : "tracking",
        // Long enough unseen to search, then reacquired.
        last_seen_tick: observations === 1 ? -200 : o.tick,
        last_seen_position: { x: 0, y: 0, z: 3 },
        reacquisitions: observations === 1 ? 0 : 1,
      };
      return o;
    },
    act: async (input) => {
      expect(input.behavior).toMatchObject({
        kind: "escort",
        continuous: true,
      });
      return {
        ...v.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 0,
          evidence: { outcome: "escort_intent_accepted" },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: abort.signal,
    maxActions: 10,
    expiresAt: Date.now() + 2000,
    generation: "g",
    progress,
    evaluate: async () => {
      throw new Error("watch/search do not select combat actions");
    },
    onProgress: (p) => {
      if (p.phase === "watch") abort.abort();
    },
  });
  expect(r.state).toBe("cancelled");
  expect(r.actions).toBe(1);
  expect(observations).toBe(2);
  expect(progress.tracking?.reacquisitions).toBe(1);
});

test("transient combat visibility failures reobserve and ask Jev beyond the old three-action limit", async () => {
  const v = view();
  damage(v);
  let requests = 0;
  const sent: AgentInput[] = [];
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  const r = await new ProtectController({
    observe: async () => structuredClone(v),
    act: async (input) => {
      sent.push(input);
      return {
        ...v.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: sent.length < 5 ? "failed" : "completed",
          reason: sent.length < 5 ? "DEFENSE_ATTACKER_NOT_VISIBLE" : null,
          elapsed_ticks: 20,
          evidence: sent.length < 5 ? {} : { strikes: 1 },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 5,
    expiresAt: Date.now() + 3000,
    generation: "g",
    progress,
    evaluate: async (state) => {
      if (++requests > 1)
        expect(state).toMatchObject({
          feedback: {
            combat_recovery: {
              attempts: requests - 1,
              reason: "DEFENSE_ATTACKER_NOT_VISIBLE",
            },
            last_behavior: { state: "failed" },
          },
        });
      return modelResponse(protectPlan(goal, v));
    },
    onProgress: () => {},
  });
  expect(requests).toBe(5);
  expect(r.state).toBe("limit");
  expect(progress.strikes).toBe(1);
  expect(progress.visibility_failures).toBe(4);
  expect(progress.combat_recovery).toBeUndefined();
  expect(new Set(sent.map((a) => a.request_id)).size).toBe(5);
  for (const a of sent) {
    expect(a.guard?.defense?.event_id).toBe("e");
    expect(a.position).toEqual({ x: 1, y: 1.4, z: 2 });
  }
});

test("repeated combat visibility failures remain bounded and cancellable", async () => {
  for (const cancel of [false, true]) {
    const v = view();
    damage(v);
    const abort = new AbortController();
    const progress: import("../src/controller/protect-controller.js").ProtectProgress =
      { phase: "starting", observed_damage: 0, questions: 0 };
    const r = await new ProtectController({
      observe: async () => v,
      act: async (a) => ({
        ...v.self,
        action: {
          action_id: a.request_id!,
          action: a.action,
          state: "failed",
          reason: "DEFENSE_PLAYER_OCCLUDED",
          elapsed_ticks: 20,
          evidence: {},
        },
      }),
    }).run(goal, v.protection!, {
      signal: abort.signal,
      maxActions: 100,
      expiresAt: Date.now() + 3000,
      generation: "g",
      progress,
      evaluate: async () => modelResponse(protectPlan(goal, v)),
      onProgress: (p) => {
        if (cancel && p.phase === "reacquiring") abort.abort();
      },
    });
    expect(r.reason).toBe(cancel ? "CANCELLED" : "COMBAT_VISIBILITY_EXHAUSTED");
    expect(r.actions).toBe(cancel ? 1 : 12);
    expect(progress.combat_recovery?.reason).toBe("DEFENSE_PLAYER_OCCLUDED");
  }
});

test("a selected attacker missing from the fresh observation is never sent an attack", async () => {
  const v = view();
  damage(v);
  let observations = 0;
  const abort = new AbortController();
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  const r = await new ProtectController({
    observe: async () => {
      const fresh = structuredClone(v);
      if (++observations > 1)
        fresh.visible = fresh.visible.filter((e) => e.entity_id !== "enemy");
      return fresh;
    },
    act: async () => {
      throw new Error("must not attack stale target");
    },
  }).run(goal, v.protection!, {
    signal: abort.signal,
    maxActions: 10,
    expiresAt: Date.now() + 1500,
    generation: "g",
    progress,
    // A slow decision reobserves before acting.
    evaluate: async () => {
      await Bun.sleep(400);
      return modelResponse(protectPlan(goal, v));
    },
    onProgress: (p) => {
      if (p.phase === "watch") abort.abort();
    },
  });
  expect(r.actions).toBe(0);
  expect(progress.visibility_failures).toBe(1);
  expect(progress.combat_recovery).toBeUndefined();
});

test("combat recovery deadline discards a late Jev choice without another action", async () => {
  const v = view();
  damage(v);
  let calls = 0;
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  const r = await new ProtectController({
    observe: async () => v,
    act: async (a) => ({
      ...v.self,
      action: {
        action_id: a.request_id!,
        action: a.action,
        state: "failed",
        reason: "DEFENSE_ATTACKER_NOT_VISIBLE",
        elapsed_ticks: 20,
        evidence: {},
      },
    }),
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 20,
    expiresAt: Date.now() + 2000,
    generation: "g",
    progress,
    evaluate: async () => {
      if (++calls === 2) progress.combat_recovery!.deadline = Date.now() - 1;
      return modelResponse(protectPlan(goal, v));
    },
    onProgress: () => {},
  });
  expect(r.reason).toBe("COMBAT_VISIBILITY_EXHAUSTED");
  expect(calls).toBe(2);
  expect(r.actions).toBe(1);
});

test("fresh protection eligibility rejects newly critical health and exhausted inventory", () => {
  const v = view();
  v.self.health = 10;
  const plan = protectPlan(goal, v);
  const watch = plan.branches["escort"]!["watch"]!;
  const recover = plan.branches["recover"]!["slot_3"]!;
  v.self.health = 5;
  expect(refreshProtectOption(protectPlan(goal, v), watch)).toBeUndefined();
  expect(refreshProtectOption(protectPlan(goal, v), recover)?.phase).toBe(
    "recover"
  );
  v.inventory.slots = v.inventory.slots.filter((i) => i.slot !== 3);
  expect(refreshProtectOption(protectPlan(goal, v), recover)).toBeUndefined();
});

test("fresh engagement matches entity identity when attacker branches reorder and refreshes observed aim", () => {
  const v = view();
  damage(v);
  v.visible.push({
    ...v.visible[1]!,
    entity_id: "second",
    position: { x: 2, y: 0, z: 6 },
  });
  v.protection!.events.push({
    ...v.protection!.events[0]!,
    event_id: "e2",
    attacker_id: "second",
  });
  const selected = protectPlan(goal, v).branches["attacker_0"]!["melee_0"]!;
  expect(selected.input?.entity_id).toBe("enemy");
  v.visible[1]!.position = { x: 1, y: 0, z: 8 };
  v.visible[2]!.position = { x: 0, y: 0, z: 3.5 };
  const fresh = protectPlan(goal, v);
  expect(fresh.branches["attacker_0"]!["melee_0"]!.input?.entity_id).toBe(
    "second"
  );
  const refreshed = refreshProtectOption(fresh, selected);
  expect(refreshed?.input?.entity_id).toBe("enemy");
  expect(refreshed?.input?.position).toEqual({ x: 1, y: 1.4, z: 8 });
});

test("health becoming critical during a Jev request discards watch and requests a new recovery choice", async () => {
  const v = view();
  hurt(v);
  v.self.health = 10;
  let observations = 0,
    decisions = 0;
  const sent: AgentInput[] = [];
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  await new ProtectController({
    observe: async () => {
      if (++observations > 1) v.self.health = 5;
      return structuredClone(v);
    },
    act: async (a) => {
      sent.push(a);
      return {
        ...v.self,
        action: {
          action_id: a.request_id!,
          action: a.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 32,
          evidence: { outcome: "consumed" },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 1,
    expiresAt: Date.now() + 2000,
    generation: "g",
    progress,
    evaluate: async () => {
      const b = modelResponse(protectPlan(goal, v));
      // The first, slow decision is revalidated against a fresh observation.
      if (++decisions === 1) {
        await Bun.sleep(400);
        b.answers["activity"] = { choice: "escort", confidence: 1 };
      }
      return b;
    },
    onProgress: () => {},
  });
  expect(decisions).toBe(2);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.behavior?.kind).toBe("recover");
  expect(progress.stale_decisions).toBe(1);
});

test("expired combat retry window allows Jev to choose healing instead of another attack", async () => {
  const v = view();
  damage(v);
  let decisions = 0;
  const sent: AgentInput[] = [];
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  const r = await new ProtectController({
    observe: async () => structuredClone(v),
    act: async (a) => {
      sent.push(a);
      if (sent.length === 1) v.self.health = 5;
      return {
        ...v.self,
        action: {
          action_id: a.request_id!,
          action: a.action,
          state: sent.length === 1 ? "failed" : "completed",
          reason: sent.length === 1 ? "BOW_AIM_LOST" : null,
          elapsed_ticks: 32,
          evidence: sent.length === 1 ? {} : { outcome: "consumed" },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 2,
    expiresAt: Date.now() + 2000,
    generation: "g",
    progress,
    evaluate: async () => {
      if (++decisions === 2)
        progress.combat_recovery!.deadline = Date.now() - 1;
      return modelResponse(protectPlan(goal, v));
    },
    onProgress: () => {},
  });
  expect(r.state).toBe("limit");
  expect(sent.map((a) => a.behavior?.kind)).toEqual(["engage", "recover"]);
  expect(progress.recoveries).toBe(1);
  expect(progress.combat_recovery).toBeUndefined();
});

test("witnessed damage to the protector offers retaliation without ward damage", () => {
  const v = view();
  damage(v);
  v.protection!.events[0]!.victim_id = v.self.entity_id!;
  v.protection!.observed_damage = 0;
  v.protection!.observed_self_damage = 2;
  const p = protectPlan(goal, v);
  expect(p.branches["attacker_0"]?.["melee_0"]?.evidence?.victim_id).toBe("a");
  expect(p.state).toMatchObject({
    observed_damage: 0,
    observed_self_damage: 2,
    confirmed_attackers: [{ attacked: ["protector"] }],
  });
  v.protection!.events[0]!.victim_id = "bystander";
  expect(protectPlan(goal, v).branches["attacker_0"]).toBeUndefined();
  v.protection!.events[0]!.victim_id = "a";
  v.visible[1]!.type = "player";
  expect(protectPlan(goal, v).branches["attacker_0"]).toBeDefined();
  expect(
    protectPlan({ ...goal, allow_player_retaliation: false }, v).branches[
      "attacker_0"
    ]
  ).toBeUndefined();
});

function facingAway(v: AgentObservation, ageTicks: number) {
  v.visible = v.visible.filter((e) => e.entity_id !== "ward");
  v.tick = 50;
  v.protection!.tracking = {
    state: "searching",
    last_seen_tick: 50 - ageTicks,
    last_seen_position: { x: 0, y: 0, z: 3 },
    reacquisitions: 0,
  };
}

test("a ward seen within 5 s still counts as seen, for its attackers too; after that it must be found", () => {
  const v = view();
  damage(v);
  v.self.health = 12;
  // Facing an attacker between glances: the ward still counts as seen.
  facingAway(v, 80);
  const p = protectPlan(goal, v);
  expect(p.branches["escort"]).toBeDefined();
  expect(p.branches["attacker_0"]?.["melee_0"]?.evidence?.victim_id).toBe(
    "ward"
  );
  expect(p.state).toMatchObject({
    protected_player: {
      entity_id: "ward",
      visible: false,
      last_seen_age_ticks: 80,
    },
  });
  facingAway(v, 101);
  expect(protectPlan(goal, v).reason).toBe("TARGET_NOT_VISIBLE");
});

test("controller executes self-defense while the ward is briefly out of view", async () => {
  const v = view();
  damage(v);
  v.protection!.events[0]!.victim_id = v.self.entity_id!;
  facingAway(v, 20);
  const sent: AgentInput[] = [];
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  const r = await new ProtectController({
    observe: async () => structuredClone(v),
    act: async (input: AgentInput): Promise<AgentSnapshot> => {
      sent.push(input);
      return {
        ...v.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 20,
          evidence: { strikes: 1 },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 1,
    expiresAt: Date.now() + 1000,
    generation: "g",
    progress,
    evaluate: async () => modelResponse(protectPlan(goal, v)),
    onProgress: () => {},
  });
  expect(r.actions).toBe(1);
  expect(sent[0]?.behavior?.kind).toBe("engage");
  expect(sent[0]?.guard?.defense?.attacker_id).toBe("enemy");
  expect(progress.decision_latency_ms).toBeGreaterThanOrEqual(0);
});

test("Jev can choose escape and a specific recovery item with no attack guard", () => {
  const v = view();
  damage(v);
  v.self.health = 5;
  v.movement.left = false;
  const plan = protectPlan(goal, v),
    b = modelResponse(plan);
  expect(plan.branches["escape"]?.["left"]).toBeUndefined();
  b.answers["activity"] = { choice: "escape", confidence: 1 };
  b.answers["escape"] = { choice: "right_slot_3", confidence: 0.3 };
  const selected = resolveProtect(plan, b);
  expect(selected.input?.behavior).toMatchObject({
    kind: "escape",
    escape_direction: "right",
  });
  expect(selected.item?.fingerprint).toBe("healing");
  expect(selected.evidence).toBeUndefined();
  v.movement.right = false;
  expect(refreshProtectOption(protectPlan(goal, v), selected)).toBeUndefined();
});

test("escape planning excludes a first step beyond the protection leash", () => {
  const v = view();
  v.self.health = 5;
  v.visible[0]!.position.z = 10;
  const plan = protectPlan(goal, v);
  expect(plan.branches["escape"]).toBeUndefined();
  expect(Object.keys(plan.questions["activity"]!.options)).toEqual(["recover"]);
});

function airborneCriticalView() {
  const v = view();
  hurt(v);
  v.self.health = 4;
  v.on_ground = false;
  v.inventory.slots = [];
  v.movement = { forward: false, backward: false, left: false, right: false };
  return v;
}

test("critical knockback waits for landing then executes only Jev's escape", async () => {
  const v = airborneCriticalView();
  let observations = 0,
    calls = 0;
  const sent: AgentInput[] = [];
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  const result = await new ProtectController({
    observe: async () => {
      if (++observations >= 3) {
        v.on_ground = true;
        v.movement.backward = true;
      }
      return v;
    },
    act: async (input) => {
      sent.push(input);
      return {
        ...v.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 20,
          evidence: { escape_completed: true },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 1,
    expiresAt: Date.now() + 3000,
    generation: "g",
    progress,
    evaluate: async () => {
      expect(v.on_ground).toBe(true);
      calls++;
      const b = modelResponse(protectPlan(goal, v));
      b.answers["activity"] = { choice: "escape", confidence: 1 };
      b.answers["escape"] = { choice: "backward", confidence: 1 };
      return b;
    },
    onProgress: ({ phase }) => {
      if (phase === "waiting_for_landing")
        expect(progress.coverage).toBe("impaired");
    },
  });
  expect(result.actions).toBe(1);
  expect(calls).toBe(1);
  expect(progress.landing_waits).toBe(2);
  expect(progress.landing_recovery).toBeUndefined();
  expect(sent[0]?.behavior).toMatchObject({
    kind: "escape",
    escape_direction: "backward",
  });
});

for (const scenario of [
  "grounded",
  "unknown",
  "timeout",
  "cancel",
  "duration",
  "registration",
  "lost-contact",
] as const) {
  test(`landing recovery fails safely: ${scenario}`, async () => {
    const v = airborneCriticalView();
    const registration = { ...v.protection! };
    if (scenario === "grounded") v.on_ground = true;
    if (scenario === "unknown") delete v.on_ground;
    const abort = new AbortController();
    const progress: import("../src/controller/protect-controller.js").ProtectProgress =
      { phase: "starting", observed_damage: 0, questions: 0 };
    let observations = 0;
    const result = await new ProtectController({
      observe: async () => {
        if (++observations > 1) {
          if (scenario === "registration")
            v.protection!.registration = "revoked";
          if (scenario === "lost-contact") v.visible = [];
        }
        return v;
      },
      act: async () => {
        throw new Error("must not act");
      },
    }).run(goal, registration, {
      signal: abort.signal,
      maxActions: 10,
      expiresAt: Date.now() + (scenario === "duration" ? 50 : 3000),
      generation: "g",
      progress,
      evaluate: async () => {
        throw new Error("must not call Jev");
      },
      onProgress: ({ phase }) => {
        if (phase === "waiting_for_landing" && scenario === "cancel")
          abort.abort();
      },
    });
    expect(result.actions).toBe(0);
    expect(result.decisions).toBe(0);
    expect(result.reason).toBe(
      {
        grounded: "PROTECTOR_HEALTH_LOW",
        unknown: "PROTECTOR_HEALTH_LOW",
        timeout: "LANDING_RECOVERY_EXHAUSTED",
        cancel: "CANCELLED",
        duration: "CONTROL_LIMIT",
        registration: "PROTECTION_UNAVAILABLE",
        "lost-contact": "LANDING_RECOVERY_EXHAUSTED",
      }[scenario]
    );
    if (scenario === "grounded" || scenario === "unknown") {
      expect(observations).toBe(1);
      expect(progress.landing_waits).toBeUndefined();
    }
    if (scenario === "timeout" || scenario === "lost-contact") {
      expect(result.elapsedMs).toBeLessThan(2000);
      expect(progress.landing_waits).toBeGreaterThan(0);
    }
  });
}

test("defensive melee is opt-in, evidence-bound and revalidated by maneuver", () => {
  const v = view();
  expect(goal.defensive_movement).toBe(true);
  expect(protectPlan(goal, v).branches["attacker_0"]).toBeUndefined();
  damage(v);
  const p = protectPlan(goal, v);
  const selected = p.branches["attacker_0"]!["melee_0_sidestep_left"]!;
  expect(selected.input?.behavior?.maneuver).toBe("sidestep_left");
  expect(selected.item?.slot).toBe(0);
  expect(refreshProtectOption(p, selected)).toEqual(selected);
  v.movement.left = false;
  expect(refreshProtectOption(protectPlan(goal, v), selected)).toBeUndefined();
  expect(
    protectPlan(goal, v).branches["attacker_0"]!["melee_0_sidestep_right"]
  ).toBeDefined();
  v.on_ground = false;
  expect(
    Object.keys(protectPlan(goal, v).branches["attacker_0"]!).some((k) =>
      k.includes("sidestep")
    )
  ).toBe(true);
  expect(
    protectPlan(goal, v).branches["attacker_0"]!["melee_0_sidestep_left"]!
      .description
  ).toContain("waits for landing");
  v.on_ground = true;
  expect(
    Object.keys(
      protectPlan({ ...goal, defensive_movement: false }, v).branches[
        "attacker_0"
      ]!
    ).some((k) => k.includes("sidestep"))
  ).toBe(false);
  v.self.health = 6;
  expect(
    protectPlan(goal, v).branches["attacker_0"]!["melee_0_sidestep_right"]
  ).toBeDefined();
});

test("defensive choices fit Jev branch limits even with a full inventory", () => {
  const v = view();
  damage(v);
  v.inventory.slots = Array.from({ length: 12 }, (_, i) => ({
    slot: i,
    type: `minecraft:weapon_${i}`,
    count: 1,
    fingerprint: `fp_${i}`,
    capability: i < 8 ? ("melee" as const) : ("bow" as const),
  }));
  v.inventory.slots.push({ slot: 12, type: "minecraft:arrow", count: 64 });
  const p = protectPlan(goal, v);
  expect(Object.keys(p.questions["attacker_0"]!.options)).toHaveLength(29);
  const b = modelResponse(p);
  b.answers["activity"] = { choice: "attacker_0", confidence: 1 };
  b.answers["attacker_0"] = {
    choice: "melee_5_sidestep_right",
    confidence: 0.1,
  };
  expect(resolveProtect(p, b).input?.behavior?.maneuver).toBe("sidestep_right");
});

test("Jev sees measured recent combat outcomes, bounded to eight without stale receipt replay", async () => {
  const v = view();
  damage(v);
  const abort = new AbortController();
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "watch", observed_damage: 0, questions: 0 };
  let calls = 0;
  await new ProtectController({
    observe: async () => {
      v.tick++;
      return structuredClone(v);
    },
    act: async (input) => {
      calls++;
      v.protection!.observed_damage += 2;
      v.protection!.observed_self_damage =
        (v.protection!.observed_self_damage ?? 0) + 1;
      return {
        ...v.self,
        action: {
          action_id: input.request_id!,
          action: "behavior",
          state: "completed",
          reason: null,
          elapsed_ticks: 20,
          evidence: {
            strikes: 1,
            defensive_steps: 5,
            observed_target_damage: 6,
          },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: abort.signal,
    maxActions: 12,
    expiresAt: Date.now() + 10000,
    generation: "g",
    progress,
    evaluate: async (state) => {
      const feedback = (
        state as {
          feedback: {
            recent_combat?: import("../src/controller/protect-controller.js").CombatOutcome[];
          };
        }
      ).feedback;
      if (calls) {
        expect(feedback.recent_combat).toHaveLength(Math.min(calls, 8));
        expect(
          feedback.recent_combat![feedback.recent_combat!.length - 1]
        ).toMatchObject({
          maneuver: "sidestep_left",
          protector_damage: 1,
          ward_damage: 2,
          strikes: 1,
          defensive_steps: 5,
        });
        expect(
          new Set(feedback.recent_combat!.map((e) => e.action_id)).size
        ).toBe(feedback.recent_combat!.length);
      }
      if (calls === 9) abort.abort();
      const b = modelResponse(protectPlan(goal, v));
      b.answers["activity"] = { choice: "attacker_0", confidence: 1 };
      b.answers["attacker_0"] = {
        choice: "melee_0_sidestep_left",
        confidence: 0.4,
      };
      return b;
    },
    onProgress: () => {},
  });
  expect(calls).toBe(9);
  expect(progress.defensive_steps).toBe(45);
  expect(progress.recent_combat).toHaveLength(8);
});

test("unproven defensive movement is opt-in and defaults to direct Jev engagement", () => {
  const defaults = protectGoalSchema.parse({
    type: "protect",
    player_entity_id: "ward",
  });
  expect(defaults.defensive_movement).toBe(false);
  const v = view();
  damage(v);
  const p = protectPlan(defaults, v);
  expect(p.branches["attacker_0"]!["melee_0"]).toBeDefined();
  expect(
    Object.keys(p.branches["attacker_0"]!).some((k) => k.includes("sidestep"))
  ).toBe(false);
});

test("incoming projectile permits a Jev movement choice but never creates retaliation permission", () => {
  const v = view();
  v.protection!.incoming = {
    tick: v.tick,
    complete: false,
    threats: [
      {
        source_id: "arrow",
        kind: "projectile_path",
        threatened_actor: "guardian",
        threatened_entity_id: "a",
        urgency: "high",
        observed_tick: v.tick,
        expires_tick: v.tick + 2,
        prediction: "estimated",
        time_to_contact_ms: 200,
        evidence: ["visible_projectile"],
      },
    ],
  };
  const p = protectPlan(goal, v);
  expect(p.branches["attacker_0"]).toBeUndefined();
  expect(p.branches["defend"]?.["left"]?.input?.behavior?.kind).toBe("guard");
  expect(p.branches["defend"]?.["left"]?.evidence).toBeUndefined();
  const b = modelResponse(p);
  b.answers["activity"] = { choice: "defend", confidence: 1 };
  b.answers["defend"] = { choice: "left", confidence: 0.5 };
  const selected = resolveProtect(p, b);
  expect(selected.input?.behavior?.maneuver).toBe("sidestep_left");
  expect((p.state as { incoming_threats: unknown }).incoming_threats).toEqual(
    v.protection!.incoming
  );
  v.movement.left = false;
  expect(refreshProtectOption(protectPlan(goal, v), selected)).toBeUndefined();
});

test("Jev sees visible enemy health and can choose offense instead of regrouping", () => {
  const v = view();
  damage(v);
  v.visible[0]!.position.z = 6;
  Object.assign(v.visible[0]!, { health: 5, max_health: 20 });
  Object.assign(v.visible[1]!, {
    health: 3,
    max_health: 20,
    velocity: { x: 0, y: 0, z: 0.1 },
    facing: { x: 0, y: 0, z: 1 },
  });
  const p = protectPlan(goal, v);
  const state = p.state as {
    confirmed_attackers: Record<string, unknown>[];
    protected_player: { health: number };
    positioning: { regroup_available: boolean };
  };
  expect(state.confirmed_attackers[0]).toMatchObject({
    remaining_health: 3,
    health_known: true,
    max_health: 20,
    velocity: { x: 0, y: 0, z: 0.1 },
    distance_from_protected_player: Math.sqrt(17),
    recent_damage: [
      {
        victim: "protected_player",
        damage: 2,
        cause: "entityAttack",
        age_ticks: 0,
      },
    ],
  });
  expect(state.protected_player.health).toBe(5);
  expect(state.positioning.regroup_available).toBe(true);
  expect(p.questions["activity"]!.options["regroup"]).toBeDefined();
  const batch = modelResponse(p);
  batch.answers["activity"] = { choice: "attacker_0", confidence: 0.2 };
  batch.answers["attacker_0"] = { choice: "melee_0", confidence: 0.2 };
  expect(resolveProtect(p, batch).input?.behavior?.kind).toBe("engage");
  batch.answers["activity"] = { choice: "regroup", confidence: 0.2 };
  batch.answers["regroup"] = { choice: "approach", confidence: 0.2 };
  expect(resolveProtect(p, batch).input?.behavior?.kind).toBe("regroup");
  delete v.visible[1]!.health;
  expect(
    (protectPlan(goal, v).state as typeof state).confirmed_attackers[0]![
      "remaining_health"
    ]
  ).toBeNull();
});
test("outside the leash only in-reach attackers are fought, and steps never move further out", () => {
  const v = view();
  damage(v);
  v.visible[0]!.position.z = 14;
  let p = protectPlan(goal, v);
  // The attacker is 2.2 blocks away: within strike reach, so self-defense stays.
  expect(p.branches["attacker_0"]?.["melee_0"]).toBeDefined();
  expect(p.state).toMatchObject({
    positioning: { outside_chase_limit: true, combat_permitted: true },
  });
  v.visible[1]!.position = { x: 1, y: 0, z: -5 };
  p = protectPlan(goal, v);
  expect(p.branches["regroup"]?.["approach"]).toBeDefined();
  expect(p.branches["attacker_0"]).toBeUndefined();
  expect(p.branches["escape"]).toBeUndefined();
  expect(p.state).toMatchObject({
    attackers_beyond_chase_limit: [{ entity_id: "enemy" }],
  });
  const chosen = p.branches["regroup"]!["approach"]!;
  v.movement.forward = false;
  p = protectPlan(goal, v);
  expect(p.reason).toBe("NO_SAFE_STEP");
  expect(refreshProtectOption(p, chosen)).toBeUndefined();
});
test("defensive variants exclude steps across the ward leash", () => {
  const v = view();
  damage(v);
  v.visible[0]!.position.z = 10;
  v.protection!.incoming = {
    tick: 1,
    complete: false,
    threats: [
      {
        source_id: "enemy",
        kind: "melee_approach",
        threatened_actor: "guardian",
        threatened_entity_id: "a",
        urgency: "high",
        observed_tick: 1,
        expires_tick: 3,
        prediction: "estimated",
        time_to_contact_ms: 0,
        evidence: ["confirmed_attacker"],
      },
    ],
  };
  const p = protectPlan(goal, v);
  expect(p.branches["defend"]).toBeUndefined();
  expect(p.branches["attacker_0"]?.["melee_0_backstep"]).toBeUndefined();
  expect(p.branches["attacker_0"]?.["melee_0_sidestep_left"]).toBeUndefined();
  expect(p.branches["attacker_0"]?.["melee_0"]).toBeDefined();
  expect(p.branches["attacker_0"]?.["bow_1"]).toBeUndefined();
  v.tick = 4;
  expect(protectPlan(goal, v).branches["attacker_0"]?.["bow_1"]).toBeDefined();
});
test("regroup plus offense keeps the Jev question tree within limits", () => {
  const v = view();
  damage(v);
  v.visible[0]!.position.z = 5;
  v.self.health = 12;
  for (const i of [2, 3]) {
    v.visible.push({ ...v.visible[1]!, entity_id: `enemy${i}` });
    v.protection!.events.push({
      ...v.protection!.events[0]!,
      event_id: `e${i}`,
      attacker_id: `enemy${i}`,
    });
  }
  v.protection!.incoming = {
    tick: 1,
    complete: false,
    threats: [
      {
        source_id: "arrow",
        kind: "projectile_path",
        threatened_actor: "guardian",
        threatened_entity_id: "a",
        urgency: "high",
        observed_tick: 1,
        expires_tick: 3,
        prediction: "estimated",
        time_to_contact_ms: 100,
        evidence: [],
      },
    ],
  };
  const p = protectPlan(goal, v);
  expect(Object.keys(p.questions)).toHaveLength(8);
  expect(
    Object.values(p.questions).every((q) => Object.keys(q.options).length <= 32)
  ).toBe(true);
});

test("an approaching hostile is offered as preemptive defense and labeled as not yet attacking", () => {
  const v = view();
  damage(v);
  Object.assign(v.protection!.events[0]!, {
    cause: "hostile_approach",
    damage: 0,
  });
  v.visible[1]!.type = "zombie";
  v.protection!.remembered_attackers = [
    {
      entity_id: "skeleton",
      type: "skeleton",
      position: { x: -6, y: 0, z: 0 },
      age_ticks: 30,
    },
  ];
  const p = protectPlan(goal, v);
  expect(p.branches["attacker_0"]?.["melee_0"]?.evidence?.cause).toBe(
    "hostile_approach"
  );
  expect(p.questions["activity"]?.options["attacker_0"]).toContain(
    "has not attacked yet"
  );
  expect(p.state).toMatchObject({
    confirmed_attackers: [
      {
        attacked: ["approaching_protected_player"],
        recent_damage: [{ victim: "none_yet", damage: 0 }],
      },
    ],
    unseen_confirmed_attackers: [
      { entity_id: "skeleton", age_ticks: 30, distance_from_protector: 6 },
    ],
  });
});

test("lost contact immediately renews native escort to search witnessed history", async () => {
  const v = view();
  v.visible = v.visible.filter((e) => e.entity_id !== "ward");
  v.tick = 200;
  v.protection!.tracking = {
    state: "searching",
    last_seen_tick: 1,
    last_seen_position: { x: 0, y: 0, z: 12 },
    reacquisitions: 0,
  };
  const abort = new AbortController();
  const sent: AgentInput[] = [];
  const r = await new ProtectController({
    observe: async () => structuredClone(v),
    act: async (input: AgentInput): Promise<AgentSnapshot> => {
      sent.push(input);
      abort.abort();
      return {
        ...v.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 20,
          evidence: { outcome: "ward_reacquired", distance_moved: 3 },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: abort.signal,
    maxActions: 5,
    expiresAt: Date.now() + 4000,
    generation: "g",
    progress: { phase: "starting", observed_damage: 0, questions: 0 },
    evaluate: async () => {
      throw new Error("search makes no model calls");
    },
    onProgress: () => {},
  });
  expect(r.state).toBe("cancelled");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.behavior).toMatchObject({
    kind: "escort",
    continuous: true,
    follow_distance: 3,
  });
});

test("a calm watch ends the session when the guardian wants to restock, but combat never does", async () => {
  const v = view();
  v.visible = v.visible.filter((e) => e.entity_id !== "enemy");
  const run = (observation: AgentObservation) =>
    new ProtectController({
      observe: async () => structuredClone(observation),
      act: async () => {
        throw new Error("no action expected");
      },
    }).run(goal, observation.protection!, {
      signal: new AbortController().signal,
      maxActions: 5,
      expiresAt: Date.now() + 1000,
      generation: "g",
      progress: { phase: "starting", observed_damage: 0, questions: 0 },
      resupplyWanted: () => true,
      evaluate: async () => {
        throw new Error("stop");
      },
      onProgress: () => {},
    });
  const calm = await run(v);
  expect(calm).toMatchObject({
    state: "needs_plan",
    reason: "RESUPPLY_NEEDED",
  });
  const fighting = view();
  damage(fighting);
  expect((await run(fighting)).reason).not.toBe("RESUPPLY_NEEDED");
});

test("a calm moment is routine: watch, follow, regroup or heal by rule, never asking the model", async () => {
  const v = view();
  v.visible = v.visible.filter((e) => e.entity_id !== "enemy");
  // Evasion arms a dodge choice, but with nothing around the guardian just watches.
  expect(protectPlan(goal, v).routine).toBeNull();
  v.visible[0]!.position.z = 6;
  expect(protectPlan(goal, v).routine?.input?.behavior?.kind).toBe("escort");
  v.visible[0]!.position.z = 14;
  expect(protectPlan(goal, v).routine?.input?.behavior?.kind).toBe("regroup");
  v.visible[0]!.position.z = 3;
  v.self.health = 12;
  expect(protectPlan(goal, v).routine).toBeNull();
  v.self.health = 9;
  expect(protectPlan(goal, v).routine?.item?.capability).toBe("healing");
  // Any recent hit or sighting, or an incoming threat, needs a real decision.
  hurt(v);
  expect(protectPlan(goal, v).routine).toBeUndefined();

  const calm = view();
  calm.visible = calm.visible.filter((e) => e.entity_id !== "enemy");
  calm.visible[0]!.position.z = 6;
  const sent: AgentInput[] = [];
  const abort = new AbortController();
  const progress: import("../src/controller/protect-controller.js").ProtectProgress =
    { phase: "starting", observed_damage: 0, questions: 0 };
  await new ProtectController({
    observe: async () => structuredClone(calm),
    act: async (input: AgentInput): Promise<AgentSnapshot> => {
      sent.push(input);
      abort.abort();
      return {
        ...calm.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 20,
          evidence: { outcome: "escort_distance_reached" },
        },
      };
    },
  }).run(goal, calm.protection!, {
    signal: abort.signal,
    maxActions: 5,
    expiresAt: Date.now() + 2000,
    generation: "g",
    progress,
    evaluate: async () => {
      throw new Error("a calm escort must not call the model");
    },
    onProgress: () => {},
  });
  expect(sent[0]?.behavior?.kind).toBe("escort");
  expect(progress).toMatchObject({
    decision_source: "routine",
    routine_decisions: 1,
  });
});

test("while calm, Jev is checked in with at most once per calm_check_ms, and never when disabled", async () => {
  const v = view();
  v.visible = v.visible.filter((e) => e.entity_id !== "enemy");
  // Slightly hurt: rules would just watch, but Jev may prefer to heal now.
  v.self.health = 14;
  const run = async (calm_check_ms: number) => {
    const g = protectGoalSchema.parse({
      type: "protect",
      player_entity_id: "ward",
      calm_check_ms,
    });
    let calls = 0;
    const sent: AgentInput[] = [];
    const abort = new AbortController();
    const started = Date.now();
    let askedAfter = 0;
    await new ProtectController({
      observe: async () => structuredClone(v),
      act: async (input: AgentInput): Promise<AgentSnapshot> => {
        sent.push(input);
        abort.abort();
        return {
          ...v.self,
          action: {
            action_id: input.request_id!,
            action: input.action,
            state: "completed",
            reason: null,
            elapsed_ticks: 30,
            evidence: { outcome: "consumed" },
          },
        };
      },
    }).run(g, v.protection!, {
      signal: abort.signal,
      maxActions: 5,
      expiresAt: Date.now() + 1500,
      generation: "g",
      progress: { phase: "starting", observed_damage: 0, questions: 0 },
      evaluate: async () => {
        calls++;
        askedAfter = Date.now() - started;
        return modelResponse(protectPlan(g, v));
      },
      onProgress: () => {},
    });
    return { calls, sent, askedAfter };
  };
  const checked = await run(400);
  expect(checked.calls).toBe(1);
  expect(checked.askedAfter).toBeGreaterThanOrEqual(400);
  expect(checked.sent[0]?.behavior?.kind).toBe("recover");
  const never = await run(0);
  expect(never.calls).toBe(0);
  expect(never.sent).toHaveLength(0);
});

test("a flying attacker is flagged, offered swoop melee, and bow shots out to 24 blocks", () => {
  const v = view();
  damage(v);
  v.visible[1]!.position = { x: 3, y: 18, z: 10 };
  const p = protectPlan(goal, v);
  expect(p.state).toMatchObject({ confirmed_attackers: [{ flying: true }] });
  expect(p.branches["attacker_0"]?.["melee_0"]?.description).toContain(
    "swoops into reach"
  );
  expect(p.branches["attacker_0"]?.["bow_1"]).toBeDefined();
  v.visible[1]!.position = { x: 3, y: 26, z: 10 };
  expect(
    protectPlan(goal, v).branches["attacker_0"]?.["bow_1"]
  ).toBeUndefined();
});

test("a quick Jev decision acts on its own observation without reobserving", async () => {
  const v = view();
  damage(v);
  let observations = 0;
  const sent: AgentInput[] = [];
  await new ProtectController({
    observe: async () => {
      observations++;
      return structuredClone(v);
    },
    act: async (input: AgentInput): Promise<AgentSnapshot> => {
      sent.push(input);
      return {
        ...v.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 20,
          evidence: { strikes: 1 },
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 1,
    expiresAt: Date.now() + 1000,
    generation: "g",
    progress: { phase: "starting", observed_damage: 0, questions: 0 },
    evaluate: async () => modelResponse(protectPlan(goal, v)),
    onProgress: () => {},
  });
  expect(sent[0]?.behavior?.kind).toBe("engage");
  expect(observations).toBe(1);
});

test("attackers stay confirmed for 30 s by default, up to 5 minutes, while calm returns 10 s after the last hit", () => {
  expect(goal.aggression_ttl_ms).toBe(30000);
  const parse = (aggression_ttl_ms: number) =>
    protectGoalSchema.safeParse({
      type: "protect",
      player: "Ward",
      aggression_ttl_ms,
    }).success;
  expect(parse(300000)).toBe(true);
  expect(parse(300001)).toBe(false);
  const v = view();
  v.visible = v.visible.filter((e) => e.entity_id !== "enemy");
  hurt(v);
  v.protection!.events[0]!.expires_at = Date.now() + 20000;
  v.tick = 150;
  expect(protectPlan(goal, v).routine).toBeUndefined();
  v.tick = 202;
  expect(protectPlan(goal, v).routine).toBeNull();
});

test("walk-first teleport recovery is explicit and requires persistent protection", () => {
  expect(
    protectGoalSchema.safeParse({
      type: "protect",
      player: "Ward",
      navigation: { recovery: "walk_then_teleport" },
    }).success
  ).toBe(false);
  expect(
    protectGoalSchema.parse({
      type: "protect",
      player: "Ward",
      persistent: true,
      navigation: { recovery: "walk_then_teleport" },
    }).navigation?.recovery
  ).toBe("walk_then_teleport");
  expect(
    protectGoalSchema.parse({
      type: "protect",
      player: "Ward",
      navigation: { recovery: "never" },
    }).navigation?.recovery
  ).toBe("never");
});

test("a calm escort is stopped before awaiting a tactical model response", async () => {
  const v = view();
  damage(v);
  v.self.navigation = {
    state: "walking",
    registration: "r",
    expires_tick: v.tick + 80,
    replans: 0,
    failed_plans: 0,
    stalled_ticks: 0,
    useful_distance: 1,
    recovery_attempts: 0,
    teleports: 0,
  };
  const sent: AgentInput[] = [];
  const abort = new AbortController();
  const result = await new ProtectController({
    observe: async () => v,
    act: async (input) => {
      sent.push(input);
      return {
        ...v.self,
        action: {
          action_id: input.request_id!,
          action: input.action,
          state: "completed",
          reason: null,
          elapsed_ticks: 0,
          evidence: {},
        },
      };
    },
  }).run(goal, v.protection!, {
    signal: abort.signal,
    maxActions: 10,
    expiresAt: Date.now() + 1000,
    generation: "g",
    progress: { phase: "starting", observed_damage: 0, questions: 0 },
    evaluate: async () => {
      expect(sent.map((x) => x.action)).toEqual(["stop"]);
      abort.abort();
      throw new Error("cancelled decision");
    },
    onProgress: () => {},
  });
  expect(result.state).toBe("cancelled");
  expect(sent).toHaveLength(1);
});

test("periodic calm check-ins do not interrupt an active walking escort", async () => {
  const v = view();
  v.visible = v.visible.filter((e) => e.entity_id !== "enemy");
  v.visible[0]!.position.z = 6;
  // A healing alternative makes a check-in meaningful when stationary.
  v.self.health = 14;
  v.self.navigation = {
    state: "walking",
    registration: "r",
    expires_tick: v.tick + 80,
    replans: 0,
    failed_plans: 0,
    stalled_ticks: 0,
    useful_distance: 1,
    recovery_attempts: 0,
    teleports: 0,
  };
  const sent: AgentInput[] = [];
  let decisions = 0;
  await new ProtectController({
    observe: async () => structuredClone(v),
    act: async (input) => {
      sent.push(input);
      return v.self;
    },
  }).run({ ...goal, calm_check_ms: 1 }, v.protection!, {
    signal: new AbortController().signal,
    maxActions: 10,
    expiresAt: Date.now() + 400,
    generation: "g",
    progress: { phase: "starting", observed_damage: 0, questions: 0 },
    evaluate: async () => {
      decisions++;
      return modelResponse(protectPlan(goal, v));
    },
    onProgress: () => {},
  });
  expect(decisions).toBe(0);
  expect(sent).toEqual([]);
});

test("shield opportunity needs measured separation and a fresh same-assignment observation", () => {
  const v = view();
  const window = new ShieldFollowup();
  const input: AgentInput = {
    action: "behavior",
    entity_id: "enemy",
    behavior: { kind: "brace", registration: "r" },
  };
  const receipt = {
    action_id: "brace-1",
    action: "behavior" as const,
    state: "completed" as const,
    reason: null,
    elapsed_ticks: 10,
    evidence: {
      outcome: "shield_spacing_observed",
      observed_separation_gain: 1.1,
    },
  };
  expect(
    window.capture(input, v, {
      ...receipt,
      evidence: { outcome: "shield_hold_complete" },
    })
  ).toBe(false);
  expect(window.capture(input, v, receipt)).toBe(true);
  expect(window.facts(v)).toBeUndefined();
  const fresh = structuredClone(v);
  fresh.tick = 12;
  fresh.visible[1]!.position.z = 4;
  const facts = window.facts(fresh)!;
  expect(facts.current_distance).toBeGreaterThan(4);
  expect(facts.source_action_id).toBe("brace-1");
  const candidate = protectPlan(goal, fresh, facts);
  expect(candidate.state).toMatchObject({ shield_followup: facts });
  expect(candidate.questions["activity"]!.instructions).toContain(
    "Never precommit"
  );
  expect(candidate.routine).toBeUndefined();
  expect(window.consume(fresh)).toMatchObject({
    source_action_id: facts.source_action_id,
    current_distance: facts.current_distance,
  });
  expect(window.facts(fresh)).toBeUndefined();
  for (const change of [
    "generation",
    "registration",
    "unseen",
    "closed",
    "expired",
    "another attacker",
  ] as const) {
    const w = new ShieldFollowup();
    w.capture(input, v, receipt);
    const changed = structuredClone(fresh);
    if (change === "generation") changed.generation = "new";
    if (change === "registration") changed.protection!.registration = "new";
    if (change === "unseen") changed.visible.pop();
    if (change === "closed") changed.visible[1]!.position.z = 1;
    if (change === "another attacker") {
      changed.visible.push({
        ...changed.visible[1]!,
        entity_id: "enemy2",
        position: { x: 0, y: 0, z: 2 },
      });
      changed.protection!.events.push({
        event_id: "new",
        attacker_id: "enemy2",
        victim_id: "a",
        damage: 1,
        tick: changed.tick,
        expires_at: Date.now() + 1000,
        cause: "entityAttack",
      });
    }
    const clock =
      change === "expired"
        ? spyOn(Date, "now").mockReturnValue(Date.now() + 1600)
        : undefined;
    try {
      expect(w.facts(changed)).toBeUndefined();
    } finally {
      clock?.mockRestore();
    }
    // A lost/expired opportunity cannot reappear later.
    expect(w.facts(fresh)).toBeUndefined();
  }
});

for (const change of ["none", "gap closes", "ward hit"] as const) {
  const gapCloses = change === "gap closes";
  const dangerChanges = change !== "none";
  test(`shield follow-up reobserves before dispatch and ${change === "none" ? "executes guarded healing" : `reconsiders when ${change}`}`, async () => {
    const v = view();
    damage(v);
    v.protection!.events[0]!.victim_id = "a";
    v.inventory.shield_equipped = true;
    v.self.health = 7;
    const candidate = {
      ...goal,
      defensive_movement: false,
    };
    const sent: AgentInput[] = [];
    let reads = 0,
      choices = 0;
    const progress: import("../src/controller/protect-controller.js").ProtectProgress =
      {
        phase: "starting",
        observed_damage: 0,
        questions: 0,
      };
    const result = await new ProtectController({
      observe: async () => {
        reads++;
        v.tick += 10;
        if (change === "ward hit" && reads === 3)
          v.protection!.observed_damage += 1;
        if (sent.length)
          v.visible[1]!.position.z = gapCloses && reads >= 3 ? 2 : 5;
        return structuredClone(v);
      },
      act: async (input) => {
        sent.push(input);
        return {
          ...v.self,
          action: {
            action_id: input.request_id!,
            action: input.action,
            state: "completed",
            reason: null,
            elapsed_ticks: 5,
            evidence:
              input.behavior?.kind === "brace"
                ? {
                    outcome: "shield_spacing_observed",
                    observed_separation_gain: 2,
                    shield_hold_ticks: 5,
                  }
                : { outcome: "consumed" },
          },
        };
      },
    }).run(candidate, v.protection!, {
      signal: new AbortController().signal,
      maxActions: 2,
      expiresAt: Date.now() + 3000,
      generation: "g",
      progress,
      evaluate: async (state, questions) => {
        choices++;
        if (choices === 2)
          expect(state).toMatchObject({
            observation: { shield_followup: { threat_id: "enemy" } },
          });
        if (choices === 3 && gapCloses)
          expect(state).not.toMatchObject({
            observation: { shield_followup: { threat_id: "enemy" } },
          });
        const branch = choices === 1 ? "defend" : "recover";
        const option =
          choices === 1
            ? "shield"
            : Object.keys(questions[branch]!.options).find(
                (k) => k !== "reassess"
              )!;
        return {
          inputTokens: 1,
          answers: {
            activity: { choice: branch, confidence: 1 },
            [branch]: { choice: option, confidence: 1 },
          },
        };
      },
      onProgress: () => {},
    });
    expect(result.actions).toBe(2);
    expect(choices).toBe(dangerChanges ? 3 : 2);
    expect(reads).toBe(dangerChanges ? 4 : 3);
    expect(sent[1]!.behavior?.kind).toBe("recover");
    expect(sent[1]!.guard?.item?.fingerprint).toBe("healing");
    expect(progress.shield_followup_opportunities).toBe(1);
    expect(progress.shield_followups ?? 0).toBe(dangerChanges ? 0 : 1);
    if (!dangerChanges)
      expect(progress.last_shield_followup).toMatchObject({
        kind: "recover",
        state: "completed",
        outcome: "consumed",
      });
  });
}

for (const kind of ["recover", "brace"] as const) {
  test(`fresh validation permits ${kind} with a recently remembered ward`, async () => {
    const v = view();
    damage(v);
    v.tick = 50;
    v.protection!.events[0]!.tick = 50;
    v.protection!.events[0]!.victim_id = "a";
    v.self.health = 7;
    v.inventory.shield_equipped = true;
    let reads = 0;
    const sent: AgentInput[] = [];
    const progress = { phase: "starting", questions: 0, observed_damage: 0 };
    const result = await new ProtectController({
      observe: async () => {
        const observation = structuredClone(v);
        if (++reads > 1) facingAway(observation, 20);
        return observation;
      },
      act: async (input) => {
        sent.push(input);
        return {
          ...v.self,
          action: {
            action_id: input.request_id!,
            action: input.action,
            state: "completed",
            reason: null,
            elapsed_ticks: 5,
            evidence:
              kind === "recover"
                ? { outcome: "consumed" }
                : { shield_hold_ticks: 5 },
          },
        };
      },
    }).run(goal, v.protection!, {
      signal: new AbortController().signal,
      generation: "g",
      progress,
      maxActions: 1,
      expiresAt: Date.now() + 1500,
      evaluate: async () => {
        await Bun.sleep(360);
        const branch = kind === "brace" ? "defend" : "recover";
        return {
          inputTokens: 1,
          answers: {
            activity: { choice: branch, confidence: 1 },
            [branch]: {
              choice: kind === "brace" ? "shield" : "slot_3",
              confidence: 1,
            },
          },
        };
      },
      onProgress: () => {},
    });
    expect(reads).toBe(2);
    expect(result.actions).toBe(1);
    expect(sent[0]?.behavior?.kind).toBe(kind);
    if (kind === "recover") expect(sent[0]?.guard?.defense).toBeUndefined();
  });
}

function tacticalHarness(
  transport: ControlTransport,
  signal = new AbortController().signal
) {
  const progress: TacticalProgress = { phase: "starting", questions: 0 };
  const tactics = new Tactics(transport, {
    signal,
    maxActions: 10,
    expiresAt: Date.now() + 10000,
    progress,
    report: (phase) => {
      progress.phase = phase;
    },
    visibilityReasons: [],
    combatMeasures: () => ({}),
    escalationContext: () => ({}),
    evaluate: async () => ({ inputTokens: 1, answers: {} }),
  });
  return { tactics, progress };
}

for (const reason of [
  "PACK_TASK_TIMEOUT",
  "BRIDGE_BACKPRESSURE",
  "WORLD_UNAVAILABLE",
]) {
  test(`read-only tactical ${reason} recovers within bounded retries`, async () => {
    let reads = 0;
    const v = view();
    const { tactics, progress } = tacticalHarness({
      observe: async () => {
        if (++reads === 1) throw new Error(reason);
        return v;
      },
      act: async () => {
        throw new Error("must not mutate");
      },
    });
    expect(await tactics.observe("g")).toBe(v);
    expect(reads).toBe(2);
    expect(progress.observation_retries).toBe(1);
    expect(progress.observation_error).toBeUndefined();
    expect(progress.recent_events?.map((event) => event.kind)).toEqual([
      "observation_started",
      "observation_failed",
      "observation_retry",
      "observation_started",
      "observation_result",
    ]);
  });
}

test("observation retries exhaust, preserve the cause, and never retry terminal failures", async () => {
  for (const [reason, expectedReads] of [
    ["PACK_TASK_TIMEOUT", 3],
    ["AGENT_NOT_OWNED", 1],
    ["OBSERVATION_UNAVAILABLE", 1],
  ] as const) {
    let reads = 0;
    const { tactics } = tacticalHarness({
      observe: async () => {
        reads++;
        throw new Error(reason);
      },
      act: async () => {
        throw new Error("must not mutate");
      },
    });
    await expect(tactics.observe("g")).rejects.toThrow(reason);
    expect(reads).toBe(expectedReads);
    expect(tactics.actions).toBe(0);
  }
});

test("cancelled tactical observation returns promptly and cannot dispatch or retry", async () => {
  const abort = new AbortController();
  let reads = 0;
  const { tactics, progress } = tacticalHarness(
    {
      observe: async () => {
        reads++;
        return new Promise(() => {});
      },
      act: async () => {
        throw new Error("must not mutate");
      },
    },
    abort.signal
  );
  const pending = tactics.observe("g");
  abort.abort();
  await expect(pending).rejects.toThrow("REQUEST_CANCELLED");
  expect(reads).toBe(1);
  expect(progress.observation_retries).toBeUndefined();
  expect(tactics.ended().state).toBe("cancelled");
});

test("tactical trace is bounded, correlates IDs, uses monotonic intervals and flags clock skew", async () => {
  const v = view();
  v.captured_at = Date.now() + 600000;
  const { tactics, progress } = tacticalHarness({
    observe: async () => v,
    act: async (input) => ({
      ...v.self,
      action: {
        action_id: input.request_id!,
        action: input.action,
        state: "completed",
        reason: null,
        elapsed_ticks: 1,
        evidence: {},
      },
    }),
  });
  tactics.observed(await tactics.observe("g"));
  await tactics.decide({}, {}, () => "watch");
  await tactics.act({ action: "stop" }, v);
  const result = progress.recent_events!.find(
    (event) => event.kind === "action_result"
  )!;
  const dispatch = progress.recent_events!.find(
    (event) => event.kind === "action_dispatched"
  )!;
  expect(result).toMatchObject({
    action_id: dispatch.action_id,
    observation_id: dispatch.observation_id,
    decision_id: dispatch.decision_id,
    native_tick: v.tick,
    native_captured_at: v.captured_at,
    health: 20,
    lifecycle: "alive",
    ward_visible: true,
    clock_skew: true,
  });
  expect(result.elapsed_ms).toBeGreaterThanOrEqual(0);
  expect(result.bridge_monotonic_ms).toBeGreaterThanOrEqual(
    dispatch.bridge_monotonic_ms
  );
  for (let i = 0; i < 80; i++) tactics.event("bounded_test");
  expect(progress.recent_events).toHaveLength(64);
});

test("unknown action receipts escalate once and are never replayed by observation recovery", async () => {
  const v = view();
  let mutations = 0;
  const { tactics, progress } = tacticalHarness({
    observe: async () => v,
    act: async () => {
      mutations++;
      throw new Error("PACK_TASK_TIMEOUT");
    },
  });
  let result;
  try {
    await tactics.act({ action: "stop" }, v);
  } catch (error) {
    result = tactics.failed(error);
  }
  expect(result).toMatchObject({
    state: "needs_plan",
    reason: "RESULT_UNKNOWN",
  });
  expect(mutations).toBe(1);
  expect(progress.recent_events?.map((event) => event.kind)).toEqual([
    "action_dispatched",
    "action_result_unknown",
    "escalation",
  ]);
});

test("native melee shield gaps require completed measured receipts and current source visibility", () => {
  const v = view();
  const input: AgentInput = {
    action: "behavior",
    entity_id: "enemy",
    behavior: {
      kind: "engage",
      registration: "r",
      style: "melee",
    },
  };
  const gap = {
    source_id: "enemy",
    baseline_tick: 1,
    observed_tick: 5,
    initial_distance: 2,
    distance: 4,
    separation_gain: 2,
    shield_raised_ticks: 4,
  };
  const receipt = {
    action_id: "melee-gap",
    action: "behavior" as const,
    state: "completed" as const,
    reason: null,
    elapsed_ticks: 4,
    evidence: { outcome: "shield_gap_reconsider", shield_gap: gap },
  };
  for (const patch of [
    { separation_gain: 0.5 },
    { distance: 3 },
    { shield_raised_ticks: 0 },
    { observed_tick: 0 },
  ]) {
    expect(
      new ShieldFollowup().capture(input, v, {
        ...receipt,
        evidence: { ...receipt.evidence, shield_gap: { ...gap, ...patch } },
      })
    ).toBe(false);
  }
  expect(
    new ShieldFollowup().capture(input, v, { ...receipt, state: "failed" })
  ).toBe(false);
  expect(
    new ShieldFollowup().capture(input, v, { ...receipt, state: "cancelled" })
  ).toBe(false);
  for (const behavior of [{ ...input.behavior!, style: "bow" as const }])
    expect(
      new ShieldFollowup().capture({ ...input, behavior }, v, receipt)
    ).toBe(false);
  const reasons: string[] = [];
  const window = new ShieldFollowup((reason) => reasons.push(reason));
  expect(window.capture(input, v, receipt)).toBe(true);
  expect(window.facts(v)).toBeUndefined();
  v.tick = 5;
  v.visible[1]!.position.z = 5;
  expect(window.facts(v)).toMatchObject({
    source_action_id: "melee-gap",
    threat_id: "enemy",
  });
  v.visible.pop();
  expect(window.facts(v)).toBeUndefined();
  expect(reasons).toEqual(["threat_not_visible"]);
});

{
  test("protect shield exposure and follow-up are automatic", async () => {
    const v = view();
    damage(v);
    v.protection!.events[0]!.victim_id = "a";
    v.inventory.shield_equipped = true;
    const progress: TacticalProgress = { phase: "starting", questions: 0 };
    const tactics = new Tactics(
      {
        observe: async () => v,
        act: async (input) => ({
          ...v.self,
          action: {
            action_id: input.request_id!,
            action: input.action,
            state: "completed",
            reason: null,
            elapsed_ticks: 5,
            evidence:
              input.behavior?.kind === "brace"
                ? {
                    shield_hold_ticks: 5,
                    outcome: "shield_spacing_observed",
                    observed_separation_gain: 2,
                  }
                : { outcome: "consumed" },
          },
        }),
      },
      {
        signal: new AbortController().signal,
        maxActions: 2,
        expiresAt: Date.now() + 2000,
        progress,
        report: () => {},
        visibilityReasons: [],
        combatMeasures: () => ({}),
        escalationContext: () => ({}),
        evaluate: async () => ({ inputTokens: 0, answers: {} }),
      }
    );
    const plan = protectPlan(goal, v);
    tactics.offered(plan);
    const shield = plan.branches["defend"]!["shield"]!;
    tactics.selected(shield);
    await tactics.act(shield.input!, v);
    v.tick = 10;
    v.visible[1]!.position.z = 5;
    expect(!!tactics.shieldFollowup(v)).toBe(true);
    tactics.shieldFollowup(v); // repeated inspection must not double count a window
    await tactics.act(
      { action: "behavior", behavior: { kind: "recover", registration: "r" } },
      v
    );
    expect(progress.shield_metrics).toMatchObject({
      offered: 1,
      selected: 1,
      started: 1,
      completed: 1,
      gaps: 1,
      valid_windows: 1,
      dispatched: 1,
      results: 1,
    });
    expect(progress.shield_followup_opportunities ?? 0).toBe(1);
    expect(progress.shield_followups ?? 0).toBe(1);
  });
}

test("provider rate-limit exhaustion escalates instead of masquerading as a local budget limit", () => {
  const { tactics, progress } = tacticalHarness({
    observe: async () => view(),
    act: async () => view().self,
  });
  expect(tactics.failed(new Error("JEV_RATE_LIMITED"))).toMatchObject({
    state: "needs_plan",
    reason: "JEV_RATE_LIMITED",
  });
  expect(progress.escalation?.reason).toBe("JEV_RATE_LIMITED");
  expect(tactics.failed(new Error("MODEL_CALL_LIMIT"))).toMatchObject({
    state: "limit",
  });
});

for (const removedFlag of [false, true])
  test(`protect rejects the removed shield-followup switch (${removedFlag})`, () => {
    expect(
      protectGoalSchema.safeParse({ ...goal, shield_followup: removedFlag })
        .success
    ).toBe(false);
  });

test("shield follow-up capture is restricted to protect assignments", () => {
  const v = view();
  delete v.protection;
  expect(
    new ShieldFollowup().capture(
      {
        action: "behavior",
        entity_id: "enemy",
        behavior: { kind: "brace", registration: "r" },
      },
      v,
      {
        action_id: "hold",
        action: "behavior",
        state: "completed",
        reason: null,
        elapsed_ticks: 5,
        evidence: {
          outcome: "shield_spacing_observed",
          observed_separation_gain: 2,
        },
      }
    )
  ).toBe(false);
});
