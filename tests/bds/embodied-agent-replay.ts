/** Frozen first-person decision fixtures. No game connection. Only --paid
 * contacts TypeSafe. These preferences are hypotheses about a single step. */
import assert from "node:assert/strict";
import { EmbodiedAgentController } from "../../src/controller/embodied/controller.js";
import type { Frame } from "../../src/controller/embodied/transport.js";
import { JevDecisionProvider } from "../../src/controller/jev.js";

const paid = process.argv.includes("--paid");
const key = process.env["TYPESAFE_API_KEY"];
if (paid) assert(key, "Set TYPESAFE_API_KEY for paid replay");
const models = ["jev-1.13.0", "jev-1.14.0"];
const log = {
  block: "minecraft:oak_log",
  face: "North",
  yaw: 0,
  pitch: 0,
  distance: 2,
  in_range: true,
};
const cases = [
  { objective: "gather", expected: "gather", item: null },
  { objective: "craft", expected: "craft_oak_planks", item: "oak_log" },
  { objective: "survive", expected: "eat", item: "bread" },
  { objective: "shelter", expected: "shelter", item: "oak_planks" },
  { objective: "explore", expected: "report_oak", item: null },
] as const;
let requests = 0;
for (const [index, scenario] of cases.entries()) {
  const { objective, expected, item } = scenario;
  const frame: Frame = {
    view: {
      name: "Pip",
      lifecycle: "alive",
      pitch: 0,
      on_ground: true,
      health: 20,
      hunger: item === "bread" ? 7 : 20,
      action: null,
      visible: [],
      blocks: item ? [] : [log],
      crosshair: item ? null : log,
      crosshair_entity: null,
      events:
        objective === "explore"
          ? [
              {
                id: 1,
                kind: "chat",
                from: "Scout",
                message: "Please scout for oak.",
              },
            ]
          : [],
      cursor: objective === "explore" ? 1 : 0,
    },
    inventory: {
      selected_slot: 0,
      slots: item
        ? [
            {
              slot: 0,
              type: "minecraft:" + item,
              count: item === "oak_planks" ? 8 : 1,
            },
          ]
        : [],
    },
  };
  const captured: { state: unknown; options: Record<string, string> }[] = [];
  const controller = new EmbodiedAgentController(
    {
      observe: async () => frame,
      act: async () => {
        throw new Error("Replay never acts");
      },
    },
    {
      choose: async (state, options) => {
        assert(Object.hasOwnProperty.call(options, expected));
        assert(!("gather" in options) || objective === "gather");
        captured.push({ state, options });
        return { choice: "request_plan", confidence: 1 };
      },
    }
  );
  const result = await controller.run({
    objective,
    allow_mining: objective === "gather",
    allow_building: objective === "shelter",
    cooperate: objective === "explore",
    duration_ms: 30000,
  });
  // Stop after capturing this decision. A paid pair can exceed the gameplay
  // freshness deadline, so execute it outside the live control window.
  assert.equal(result.reason, "PLANNER_REQUESTED");
  assert.equal(captured.length, 1);
  const { state, options } = captured[0]!;
  if (paid) {
    for (const model of index % 2 ? [...models].reverse() : models) {
      assert(++requests <= 10);
      const provider = new JevDecisionProvider({ apiKey: key!, model });
      const start = performance.now();
      try {
        const answer = await provider.choose(
          state,
          options,
          new AbortController().signal
        );
        console.log(
          JSON.stringify({
            objective,
            model,
            resolved: answer.model,
            expected,
            choice: answer.choice,
            match: answer.choice === expected,
            ms: performance.now() - start,
            tokens: answer.inputTokens,
          })
        );
      } catch (error) {
        console.log(
          JSON.stringify({
            objective,
            model,
            failure: error instanceof Error ? error.message : "UNAVAILABLE",
          })
        );
        throw error;
      }
    }
  }
}
console.log(JSON.stringify({ scenarios: cases.length, requests }));
