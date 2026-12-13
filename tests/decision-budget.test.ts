import { budgetedProvider } from "../src/controller/runtime.js";
import { expect, test } from "bun:test";
import { decisionPayload } from "../src/controller/decision-budget.js";
import {
  configuredJevModel,
  DEFAULT_JEV_MODEL,
  JevDecisionProvider,
} from "../src/controller/jev.js";
import {
  protectPlan,
  protectGoalSchema,
} from "../src/controller/protect-policy.js";
import { promptFixture } from "./fixtures/jev-prompt-fixtures.js";

test("large legal combat plans preserve every criterion and candidate within the request budget", () => {
  const view = promptFixture("melee");
  view.self.health = 5;
  const sword = view.inventory.slots[0]!;
  view.inventory.slots = [
    ...Array.from({ length: 6 }, (_, i) => ({
      ...sword,
      slot: i,
      durability: 250 - i,
      fingerprint: `sword${i}`,
    })),
    ...view.inventory.slots
      .slice(1)
      .map((item) => ({ ...item, slot: item.slot + 5 })),
  ];
  // Exercise the full bounded set, including duplicated weapon metadata and recovery branches.
  view.hunger = 8;
  view.inventory.shield_equipped = true;
  const bow = view.inventory.slots.find((item) => item.capability === "bow")!;
  view.inventory.slots = view.inventory.slots.filter(
    (item) => item.capability !== "bow"
  );
  for (const item of view.inventory.slots.filter(
    (item) => item.capability === "melee"
  ))
    item.enchantments = [
      { id: "minecraft:sharpness", level: 5 },
      { id: "minecraft:unbreaking", level: 3 },
      { id: "minecraft:looting", level: 3 },
    ];
  view.inventory.slots.push(
    ...Array.from({ length: 4 }, (_, i) => ({
      ...bow,
      slot: 12 + i,
      durability: 350 - i,
      fingerprint: `bow${i}`,
    }))
  );
  view.inventory.slots.push(
    ...[
      "bread",
      "cooked_beef",
      "golden_carrot",
      "baked_potato",
      "cooked_porkchop",
      "cooked_chicken",
      "apple",
    ].map((type, i) => ({
      slot: 20 + i,
      type: `minecraft:${type}`,
      count: 4,
      capability: "food" as const,
      fingerprint: `food${i}`,
    }))
  );
  view.protection!.events.push({
    ...view.protection!.events[0]!,
    event_id: "selfhit",
    victim_id: "guard",
  });
  const enemy = view.visible[1]!;
  for (let i = 1; i < 3; i++) {
    view.visible.push({
      ...enemy,
      entity_id: `enemy${i}`,
      position: { x: i + 1, y: 0, z: 2 },
    });
    view.protection!.events.push({
      ...view.protection!.events[0]!,
      event_id: `event${i}`,
      attacker_id: `enemy${i}`,
    });
  }
  const plan = protectPlan(
    protectGoalSchema.parse({
      type: "protect",
      player_entity_id: "ward",
      defensive_movement: true,
    }),
    view
  );
  const state = { observation: plan.state };
  const payload = decisionPayload(DEFAULT_JEV_MODEL, state, plan.questions);
  expect(payload.length).toBeLessThanOrEqual(48000);
  const wire = JSON.parse(payload);
  expect(wire.state.decision_context).toEqual(state);
  const expand = (text: string) =>
    text.replace(
      /\{\{(c\d+)\}\}/g,
      (_match, key: string) => wire.state.shared_clauses[key]
    );
  for (const [id, question] of Object.entries(plan.questions)) {
    expect(Object.keys(wire.questions[id].criteria)).toEqual(
      Object.keys(question.options)
    );
    for (const [option, criterion] of Object.entries(question.options))
      expect(expand(wire.questions[id].criteria[option])).toBe(criterion);
    expect(expand(wire.questions[id].instructions)).toContain(
      question.instructions
    );
  }
});

test("irreducible oversized state fails before contacting Jev", async () => {
  let called = false;
  const provider = new JevDecisionProvider({
    apiKey: "fixture",
    fetch: (async () => {
      called = true;
      throw Error("secret");
    }) as unknown as typeof fetch,
  });
  await expect(
    provider.choose(
      { large: "x".repeat(50000) },
      { go: "go" },
      new AbortController().signal
    )
  ).rejects.toThrow("DECISION_INPUT_TOO_LARGE");
  expect(called).toBe(false);
});

for (const [status, code] of [
  [401, "JEV_AUTH_ERROR"],
  [429, "JEV_RATE_LIMITED"],
  [503, "JEV_OVERLOADED"],
  [400, "JEV_REQUEST_REJECTED"],
] as const)
  test(`provider preserves sanitized HTTP ${status} cause`, async () => {
    const provider = new JevDecisionProvider({
      apiKey: "fixture",
      fetch: (async () =>
        new Response("secret response", { status })) as unknown as typeof fetch,
    });
    await expect(
      provider.choose({}, { go: "go" }, new AbortController().signal)
    ).rejects.toThrow(code);
  });

test("provider distinguishes transport and invalid body failures without leaking messages", async () => {
  for (const [fetcher, code] of [
    [
      async () => {
        throw Error("secret transport details");
      },
      "JEV_TRANSPORT_ERROR",
    ],
    [async () => new Response("not JSON"), "JEV_INVALID_RESPONSE"],
    [async () => Response.json({}), "JEV_INVALID_RESPONSE"],
  ] as const) {
    const provider = new JevDecisionProvider({
      apiKey: "fixture",
      fetch: fetcher as unknown as typeof fetch,
    });
    await expect(
      provider.choose({}, { go: "go" }, new AbortController().signal)
    ).rejects.toThrow(code);
  }
});

test("admission rejections leave the budget available for the next HTTP dispatch", async () => {
  const budget = {
    model_calls: 0,
    model_attempts: 0,
    reason: "",
    limits: { max_model_calls: 1 },
  };
  let calls = 0;
  const real = new JevDecisionProvider({
    apiKey: "fixture",
    fetch: (async () => {
      calls++;
      return new Response("", { status: 429 });
    }) as unknown as typeof fetch,
  });
  const provider = budgetedProvider(real, "a", budget);
  const ask = (deadline: number) =>
    provider.choose({}, { go: "go" }, new AbortController().signal, {
      agentId: "a",
      deadline,
    });
  await expect(ask(0)).rejects.toThrow("JEV_STALE");
  expect(budget.model_calls).toBe(0);
  await expect(ask(Date.now() + 10000)).rejects.toThrow("JEV_RATE_LIMITED");
  await expect(ask(Date.now() + 10000)).rejects.toThrow("MODEL_CALL_LIMIT");
  expect(calls).toBe(1);
  expect(budget).toMatchObject({
    model_attempts: 2,
    model_calls: 1,
    reason: "MODEL_CALL_LIMIT",
  });
});

test("single question cap includes the UTF-8 bytes of shared state", () => {
  expect(() =>
    decisionPayload(
      DEFAULT_JEV_MODEL,
      { text: "地".repeat(10800) },
      { action: { instructions: "Pick one", options: { wait: "wait" } } }
    )
  ).toThrow("DECISION_INPUT_TOO_LARGE");
});

test("Jev defaults to 1.14 and honors an explicit model pin", () => {
  expect(configuredJevModel({})).toBe("jev-1.14.0");
  expect(configuredJevModel({ TYPESAFE_MODEL: "" })).toBe("jev-1.14.0");
  expect(configuredJevModel({ TYPESAFE_MODEL: "jev-1.13.0" })).toBe(
    "jev-1.13.0"
  );
});
