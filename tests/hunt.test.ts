import { expect, test } from "bun:test";
import {
  huntGoalSchema,
  huntPlan,
  searchWaypoint,
  type SearchMemory,
} from "../src/controller/hunt-policy.js";
import { goalToolSchema } from "../src/controller/goals.js";
import type {
  AgentObservation,
  HuntQuarryView,
} from "../src/agent/protocol.js";

const goal = huntGoalSchema.parse({ type: "hunt", players: ["Prey"] });
const memory = (): SearchMemory => ({ index: 0, searched: {} });
const sword = {
  slot: 0,
  type: "minecraft:iron_sword",
  count: 1,
  fingerprint: "sword",
  capability: "melee" as const,
};
function view(
  quarry: Partial<HuntQuarryView> = {},
  extra: Partial<AgentObservation> = {}
): AgentObservation {
  return {
    generation: "g",
    tick: 1000,
    captured_at: Date.now(),
    self: {
      agent_id: "hunter",
      identity: "hunter",
      name: "Hunter",
      generation: "g",
      lifecycle: "alive",
      player_name: "Hunter",
      display_name: "Hunter",
      entity_id: "hunter",
      position: { x: 0, y: 0, z: 0 },
      health: 20,
      action: null,
    },
    camera: {
      eye: { x: 0, y: 1.6, z: 0 },
      yaw: 0,
      pitch: 0,
      fov: 80,
      maxDistance: 32,
    },
    blocks: [],
    visible: [
      {
        entity_id: "prey",
        type: "player",
        name: "Prey",
        position: { x: 0, y: 0, z: 4 },
        distance: 4,
        bearing: 0,
        health: 20,
      },
    ],
    inventory: { selected_slot: 0, slots: [sword] },
    movement: { forward: true, backward: true, left: true, right: true },
    sampling: { rays: 45, entity_limit: 32, complete: false },
    hunt: {
      registration: "r",
      quarry: [
        {
          name: "Prey",
          entity_id: "prey",
          state: "hunting",
          kills: 0,
          ...quarry,
        },
      ],
      kills: [],
      events: [],
      observed_self_damage: 0,
      observed_quarry_damage: 0,
      hunting_from: Date.now() - 1000,
      incomplete: false,
    },
    ...extra,
  };
}
const hit = (attacker: string) => ({
  event_id: `hit-${attacker}`,
  tick: 990,
  expires_at: Date.now() + 30000,
  victim_id: "hunter",
  attacker_id: attacker,
  cause: "entityAttack",
  damage: 3,
});

test("hunters offer shield spacing and delayed apple recovery under pressure", () => {
  const v = view();
  v.self.health = 8;
  v.inventory.shield_equipped = true;
  v.inventory.slots.push({
    slot: 1,
    type: "minecraft:golden_apple",
    count: 2,
    fingerprint: "apple",
    capability: "regeneration",
  });
  v.hunt!.events.push(hit("prey"));
  let plan = huntPlan(goal, v, memory());
  expect(plan.branches["escape"]!["brace"]?.input?.behavior?.kind).toBe(
    "brace"
  );
  expect(plan.questions["escape"]?.instructions).toContain("shield hold");
  expect(plan.branches["recover"]!["slot_1"]?.item?.capability).toBe(
    "regeneration"
  );
  v.effects = [{ id: "regeneration", amplifier: 1, duration: 50 }];
  v.inventory.shield_equipped = false;
  plan = huntPlan(goal, v, memory());
  expect(plan.branches["escape"]?.["brace"]).toBeUndefined();
  expect(plan.branches["recover"]).toBeUndefined();
});

test("full hunt decision including shield remains within Jev's eight-question budget", () => {
  const v = view();
  v.self.health = 6;
  v.inventory.shield_equipped = true;
  v.inventory.slots.push({
    slot: 1,
    type: "minecraft:golden_apple",
    count: 1,
    fingerprint: "apple",
    capability: "regeneration",
  });
  for (const id of ["prey2", "prey3", "mob1", "mob2"]) {
    v.visible.push({
      ...v.visible[0]!,
      entity_id: id,
      name: id,
      type: id.startsWith("mob") ? "minecraft:zombie" : "player",
    });
    if (id.startsWith("prey"))
      v.hunt!.quarry.push({ ...v.hunt!.quarry[0]!, name: id, entity_id: id });
    else v.hunt!.events.push(hit(id));
  }
  const plan = huntPlan(
    huntGoalSchema.parse({ type: "hunt", players: ["Prey", "prey2", "prey3"] }),
    v,
    memory()
  );
  expect(Object.keys(plan.questions)).toHaveLength(8);
  expect(plan.branches["escape"]?.["brace"]).toBeDefined();
  expect(plan.branches["recover"]).toBeDefined();
});

test("hunt contract: unique named players, Jev only, bounded limits", () => {
  expect(goal).toMatchObject({
    tracking: "sight",
    head_start_ms: 10000,
    until: "all_killed",
    respawn_grace_ms: 30000,
    allow_retaliation: "mobs",
    announce: true,
  });
  for (const players of [
    [],
    ["A", "A"],
    Array.from({ length: 9 }, (_, i) => `P${i}`),
  ])
    expect(huntGoalSchema.safeParse({ type: "hunt", players }).success).toBe(
      false
    );
  expect(
    huntGoalSchema.safeParse({
      type: "hunt",
      players: ["A"],
      tracking: "compass",
    }).success
  ).toBe(false);
  const start = {
    action: "start",
    agent: "Hunter",
    request_id: "h",
    goal: { type: "hunt", players: ["Prey"] },
  };
  expect(goalToolSchema.parse(start)).toMatchObject({ decision: "jev" });
  for (const decision of ["auto", "rules"])
    expect(goalToolSchema.safeParse({ ...start, decision }).success).toBe(
      false
    );
  expect(
    goalToolSchema.safeParse({ ...start, limits: { duration_ms: 600000 } })
      .success
  ).toBe(false);
});

test("the head start and an absent quarry wait without acting", () => {
  const early = view();
  early.hunt!.hunting_from = Date.now() + 5000;
  expect(huntPlan(goal, early, memory())).toMatchObject({
    waiting: "head_start",
  });
  for (const state of [
    "offline",
    "respawning",
    "grace",
    "out_of_bounds",
    "killed",
  ] as const) {
    const v = view({ state });
    v.visible = [];
    expect(huntPlan(goal, v, memory())).toMatchObject({ waiting: "waiting" });
  }
});

test("rules search and pursue without a model call; contact asks Jev", () => {
  const far = view();
  far.visible[0]!.position = { x: 0, y: 0, z: 15 };
  let plan = huntPlan(goal, far, memory());
  expect(plan.questions).toEqual({});
  expect(plan.routine).toMatchObject({
    phase: "pursue",
    quarry: "prey",
    input: {
      entity_id: "prey",
      behavior: { kind: "pursue", registration: "r" },
    },
  });
  const unseen = view({
    last_seen: { position: { x: 10, y: 0, z: 10 }, tick: 900 },
  });
  unseen.visible = [];
  plan = huntPlan(goal, unseen, memory());
  expect(plan.routine).toMatchObject({
    phase: "search",
    sighting: { name: "Prey", tick: 900 },
    input: { position: { x: 10, y: 0, z: 10 }, behavior: { kind: "search" } },
  });
  // A searched sighting gives way to a sweep.
  plan = huntPlan(goal, unseen, { index: 0, searched: { Prey: 900 } });
  expect(plan.routine?.sighting).toBeUndefined();
  expect(plan.routine?.input?.position).not.toEqual({ x: 10, y: 0, z: 10 });
  plan = huntPlan(goal, view(), memory());
  expect(plan.routine).toBeUndefined();
  expect(Object.keys(plan.questions["activity"]!.options)).toEqual([
    "quarry_0",
    "escape",
  ]);
  expect(Object.keys(plan.branches["quarry_0"]!)).toEqual(["melee_0"]);
  expect(plan.branches["quarry_0"]!["melee_0"]).toMatchObject({
    phase: "engage",
    quarry: "prey",
    item: { slot: 0 },
    input: { behavior: { kind: "engage", style: "melee" } },
  });
});

test("only huntable quarries are ever offered; other players never are", () => {
  const v = view();
  v.visible.push({
    entity_id: "bystander",
    type: "player",
    name: "Bystander",
    position: { x: 1, y: 0, z: 2 },
    distance: 2,
    bearing: 0,
  });
  const plan = huntPlan(goal, v, memory());
  const offered = Object.values(plan.branches).flatMap((b) =>
    Object.values(b).map((o) => o.input?.entity_id)
  );
  expect(offered).not.toContain("bystander");
  for (const state of [
    "grace",
    "respawning",
    "killed",
    "out_of_bounds",
  ] as const) {
    const p = huntPlan(goal, view({ state }), memory());
    expect(p.routine?.quarry).toBeUndefined();
    expect(
      Object.keys(p.branches).filter((k) => k.startsWith("quarry"))
    ).toEqual([]);
  }
});

test("weapon bundles come from real inventory: unarmed without a weapon, bows only with arrows", () => {
  const v = view();
  v.inventory.slots = [
    {
      slot: 3,
      type: "minecraft:bow",
      count: 1,
      fingerprint: "bow",
      capability: "bow",
    },
  ];
  let plan = huntPlan(goal, v, memory());
  expect(Object.keys(plan.branches["quarry_0"]!)).toEqual(["unarmed"]);
  v.inventory.slots.push({
    slot: 4,
    type: "minecraft:arrow",
    count: 16,
    fingerprint: "arrows",
  });
  plan = huntPlan(goal, v, memory());
  expect(Object.keys(plan.branches["quarry_0"]!).sort()).toEqual([
    "bow_3",
    "unarmed",
  ]);
});

test("retaliation follows allow_retaliation and needs a hit on the hunter", () => {
  const zombie = {
    entity_id: "zombie",
    type: "zombie",
    position: { x: 3, y: 0, z: 0 },
    distance: 3,
    bearing: 90,
  };
  const stranger = { ...zombie, entity_id: "stranger", type: "player" };
  const v = view();
  v.visible = [zombie, stranger];
  expect(huntPlan(goal, v, memory()).branches["defend_0"]).toBeUndefined();
  v.hunt!.events = [hit("zombie"), hit("stranger")];
  const defended = (g: typeof goal) =>
    Object.keys(huntPlan(g, v, memory()).branches)
      .filter((k) => k.startsWith("defend"))
      .map(
        (k) =>
          huntPlan(g, v, memory()).branches[k]!["melee_0"]!.input!.entity_id
      );
  expect(defended(goal)).toEqual(["zombie"]);
  expect(defended({ ...goal, allow_retaliation: "mobs_and_players" })).toEqual([
    "zombie",
    "stranger",
  ]);
  expect(defended({ ...goal, allow_retaliation: "none" })).toEqual([]);
  expect(
    huntPlan(goal, v, memory()).branches["defend_0"]!["melee_0"]
  ).toMatchObject({
    phase: "defend",
    evidence: { event_id: "hit-zombie" },
  });
});

test("the arena bounds search, escape and the return of a strayed hunter", () => {
  const arena = { ...goal, arena: { center: { x: 0, y: 0, z: 0 }, radius: 8 } };
  const out = view();
  out.self.position = { x: 20, y: 0, z: 0 };
  out.visible = [];
  expect(huntPlan(arena, out, memory()).routine).toMatchObject({
    phase: "return",
    input: { position: { x: 0, y: 0, z: 0 } },
  });
  const edge = view();
  edge.self.position = { x: 0, y: 0, z: -7.9 };
  edge.self.health = 4;
  const escape = huntPlan(arena, edge, memory()).branches["escape"] ?? {};
  // Facing +z at the arena's -z edge: stepping backward would leave it.
  expect(Object.keys(escape)).not.toContain("backward");
  const inside = view();
  inside.visible = [];
  const sweep = memory();
  for (let i = 0; i < 16; i++) {
    const p = searchWaypoint(arena, inside, sweep).point;
    expect(Math.hypot(p.x, p.z)).toBeLessThanOrEqual(8);
    sweep.index++;
  }
});

test("a blocked pursuit puts a distant quarry in contact for a bow", () => {
  const v = view();
  v.visible[0]!.position = { x: 0, y: 0, z: 15 };
  v.inventory.slots.push(
    {
      slot: 3,
      type: "minecraft:bow",
      count: 1,
      fingerprint: "bow",
      capability: "bow",
    },
    { slot: 4, type: "minecraft:arrow", count: 16, fingerprint: "arrows" }
  );
  const plan = huntPlan(goal, v, { index: 0, searched: {}, blocked: "prey" });
  expect(plan.routine).toBeUndefined();
  expect(Object.keys(plan.branches["quarry_0"]!)).toEqual([
    "bow_3",
    "melee_0",
    "pursue",
  ]);
});
