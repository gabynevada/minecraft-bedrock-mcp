import { historicalPrompts } from "./fixtures/tactical-prompt-baselines.js";
import { expect, test } from "bun:test";
import {
  protectGoalSchema,
  protectPlan,
  resolveProtect,
} from "../src/controller/protect-policy.js";
import { huntGoalSchema, huntPlan } from "../src/controller/hunt-policy.js";
import { resolveOption } from "../src/controller/tactical.js";
import {
  promptFixture,
  huntPromptFixture,
} from "./fixtures/jev-prompt-fixtures.js";

for (const kind of ["melee", "bow", "heal"] as const) {
  test(`compact protect ${kind} keeps every permitted bundle and rejection guard`, () => {
    const goal = protectGoalSchema.parse({
      type: "protect",
      player_entity_id: "ward",
    });
    const view = promptFixture(kind);
    const canonical = protectPlan(goal, view),
      original = historicalPrompts(canonical, "protect"),
      compact = historicalPrompts(canonical, "protect", "compact");
    expect(compact.branches).toEqual(original.branches);
    expect(compact.state).toEqual(original.state);
    expect(Object.keys(compact.questions).sort()).toEqual(
      [
        "activity",
        ...Object.keys(compact.questions["activity"]!.options),
      ].sort()
    );
    expect(JSON.stringify(compact.questions).length).toBeLessThan(
      JSON.stringify(original.questions).length
    );
    for (const activity of Object.keys(
      original.questions["activity"]!.options
    )) {
      expect(compact.questions[activity]!.options).toEqual(
        original.questions[activity]!.options
      );
      for (const action of Object.keys(original.branches[activity]!)) {
        const result = {
          answers: {
            activity: { choice: activity, confidence: 0.5 },
            [activity]: { choice: action, confidence: 0.5 },
          },
          inputTokens: 0,
        };
        expect(resolveProtect(compact, result)).toEqual(
          resolveProtect(original, result)
        );
      }
    }
    const forbidden = {
      answers: {
        activity: { choice: "escort", confidence: 1 },
        escort: { choice: "watch", confidence: 1 },
      },
      inputTokens: 0,
    };
    expect(() => resolveProtect(compact, forbidden)).toThrow(
      "INVALID_DECISION"
    );
    expect(compact.questions["escort"]).toBeUndefined();
  });
  test(`compact hunt ${kind} keeps every permitted bundle`, () => {
    const goal = huntGoalSchema.parse({ type: "hunt", players: ["Quarry"] });
    const view = huntPromptFixture(kind),
      memory = { index: 0, searched: {}, blocked: "attacker" };
    const canonical = huntPlan(goal, view, memory),
      original = historicalPrompts(canonical, "hunt"),
      compact = historicalPrompts(canonical, "hunt", "compact");
    expect(compact.branches).toEqual(original.branches);
    expect(compact.state).toEqual(original.state);
    expect(JSON.stringify(compact.questions).length).toBeLessThan(
      JSON.stringify(original.questions).length
    );
    for (const activity of Object.keys(
      original.questions["activity"]!.options
    )) {
      expect(compact.questions[activity]!.options).toEqual(
        original.questions[activity]!.options
      );
      for (const action of Object.keys(original.branches[activity]!)) {
        const result = {
          answers: {
            activity: { choice: activity, confidence: 0.5 },
            [activity]: { choice: action, confidence: 0.5 },
          },
          inputTokens: 0,
        };
        expect(resolveOption(compact, result)).toEqual(
          resolveOption(original, result)
        );
      }
    }
  });
}
