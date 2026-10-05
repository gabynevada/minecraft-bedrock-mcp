import { expect, test } from "bun:test";
import { decisionPayload } from "../src/controller/decision-budget.js";
import { JevDecisionProvider } from "../src/controller/jev.js";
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
  const payload = decisionPayload("jev-1.13.0", state, plan.questions);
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
