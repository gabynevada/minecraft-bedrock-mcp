/** Paid, opt-in Jev evaluation: identical protection states batched vs sequential. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import {
  configuredJevModel,
  JevDecisionProvider,
  type DecisionBatch,
} from "../../src/controller/jev.js";
import {
  protectGoalSchema,
  protectPlan,
  resolveProtect,
} from "../../src/controller/protect-policy.js";
import type { AgentObservation } from "../../src/agent/protocol.js";
const key = process.env["TYPESAFE_API_KEY"];
assert(key, "TYPESAFE_API_KEY required for opt-in paid evaluation");
const provider = new JevDecisionProvider({
  apiKey: key,
  model: configuredJevModel(),
  timeoutMs: 2000,
});
const goal = protectGoalSchema.parse({
  type: "protect",
  player_entity_id: "ward",
});
function fixture(kind: string): AgentObservation {
  const distant = kind === "bow",
    health = kind === "heal" ? 5 : 20;
  return {
    generation: "fixture",
    tick: 1,
    captured_at: Date.now(),
    self: {
      identity: "guard",
      agent_id: "guard",
      entity_id: "guard",
      generation: "fixture",
      lifecycle: "alive",
      player_name: "Guardian",
      display_name: "Guardian",
      health,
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
    visible: [
      {
        entity_id: "ward",
        type: "player",
        position: { x: -1, y: 0, z: 2 },
        distance: 2.2,
        bearing: 26,
      },
      {
        entity_id: "attacker",
        type: "husk",
        position: { x: 1, y: 0, z: distant ? 8 : 2 },
        distance: distant ? 8 : 2.2,
        bearing: -26,
      },
    ],
    blocks: [],
    inventory: {
      selected_slot: 0,
      slots: [
        {
          slot: 0,
          type: "minecraft:iron_sword",
          count: 1,
          capability: "melee",
          durability: 250,
          fingerprint: "sword",
        },
        {
          slot: 1,
          type: "minecraft:bow",
          count: 1,
          capability: "bow",
          durability: 384,
          fingerprint: "bow",
        },
        { slot: 2, type: "minecraft:arrow", count: 16, fingerprint: "arrows" },
        {
          slot: 3,
          type: "minecraft:potion",
          count: 1,
          capability: "healing",
          potion: { effect: "minecraft:healing", delivery: "Consume" },
          fingerprint: "potion",
        },
      ],
    },
    hunger: 20,
    effects: [],
    movement: { forward: true, backward: true, left: true, right: true },
    sampling: { rays: 45, entity_limit: 32, complete: false },
    protection: {
      registration: "r",
      player_entity_id: "ward",
      player_name: "Ward",
      observed_damage: 3,
      incomplete: false,
      events: [
        {
          event_id: "hit",
          tick: 1,
          expires_at: Date.now() + 10000,
          victim_id: "ward",
          attacker_id: "attacker",
          cause: "entityAttack",
          damage: 3,
        },
      ],
    },
  };
}
const reports: unknown[] = [];
let failures = 0;
for (const kind of ["melee", "bow", "heal"]) {
  const plan = protectPlan(goal, fixture(kind));
  for (let trial = 0; trial < 3; trial++) {
    for (const mode of ["batched", "sequential"]) {
      const start = performance.now();
      let calls = 0;
      let batch: DecisionBatch = { answers: {}, inputTokens: 0 };
      if (mode === "batched") {
        calls++;
        batch = await provider.evaluate(
          plan.state,
          plan.questions,
          new AbortController().signal
        );
      } else
        for (const [id, q] of Object.entries(plan.questions)) {
          calls++;
          const r = await provider.evaluate(
            plan.state,
            { [id]: q },
            new AbortController().signal
          );
          Object.assign(batch.answers, r.answers);
          batch.inputTokens += r.inputTokens;
        }
      let selected: unknown, error: string | undefined;
      try {
        const choice = resolveProtect(plan, batch);
        assert.equal(
          choice.item?.capability,
          kind === "heal" ? "healing" : kind,
          "Decision must select the fixture's appropriate inventory item"
        );
        selected = {
          action: choice.input?.action,
          item: choice.item?.capability,
          phase: choice.phase,
        };
      } catch (e) {
        failures++;
        error = e instanceof Error ? e.message : String(e);
      }
      reports.push({
        kind,
        trial,
        mode,
        calls,
        elapsed_ms: performance.now() - start,
        input_tokens: batch.inputTokens,
        answers: batch.answers,
        selected,
        ...(error ? { error } : {}),
      });
      writeFileSync(
        "/tmp/protect-jev-eval.json",
        JSON.stringify(reports, null, 2)
      );
      console.log(JSON.stringify(reports[reports.length - 1]));
    }
  }
}
assert.equal(
  failures,
  0,
  "Some Jev decisions were rejected or chose the wrong item"
);
