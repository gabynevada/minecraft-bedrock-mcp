import { historicalPrompts } from "./fixtures/tactical-prompt-baselines.js";
import { expect, test } from "bun:test";
import {
  combatScenarios,
  combatScenarioFixture,
  combatScenarioPlan,
} from "./fixtures/jev-combat-scenarios.js";
import { resolveOption } from "../src/controller/tactical.js";
for (const scenario of combatScenarios)
  test(`combat rubric preserves permitted bundles and uncertainty: ${scenario.name}`, () => {
    const fixture = combatScenarioFixture(scenario);
    const baseline = combatScenarioPlan(scenario, false, fixture),
      candidate = combatScenarioPlan(scenario, true, fixture);
    // The deployed default must stay byte-for-byte equal to established
    // instructions while the rejected rubric remains an evaluation variant.
    expect(baseline.questions).toEqual(
      historicalPrompts(baseline, fixture.hunt ? "hunt" : "protect").questions
    );
    expect(candidate.branches).toEqual(baseline.branches);
    expect(candidate.state).toEqual(baseline.state);
    expect(Object.keys(candidate.questions)).toEqual(
      Object.keys(baseline.questions)
    );
    let expectedAvailable = false;
    for (const activity of Object.keys(
      candidate.questions["activity"]!.options
    )) {
      expect(candidate.questions[activity]!.options).toEqual(
        baseline.questions[activity]!.options
      );
      for (const [action, option] of Object.entries(
        candidate.branches[activity]!
      )) {
        expectedAvailable ||= fixture.expected(option);
        const batch = {
          answers: {
            activity: { choice: activity, confidence: 0.5 },
            [activity]: { choice: action, confidence: 0.5 },
          },
          inputTokens: 0,
        };
        expect(resolveOption(candidate, batch)).toEqual(
          resolveOption(baseline, batch)
        );
      }
    }
    expect(expectedAvailable).toBe(true);
    if (scenario.name === "protect_missing_heal")
      expect(
        Object.values(candidate.branches)
          .flatMap((branch) => Object.values(branch))
          .some((option) => option.item?.capability === "healing")
      ).toBe(false);
    if (scenario.name === "protect_closing_gap") {
      expect(
        (candidate.state as Record<string, unknown>)["shield_followup"]
      ).toBeUndefined();
      expect(
        Object.values(candidate.branches)
          .flatMap((branch) => Object.values(branch))
          .some((option) => option.input?.behavior?.style === "bow")
      ).toBe(false);
    }
    if (scenario.name === "protect_melee_pressure")
      expect(
        Object.keys(candidate.branches["attacker_0"]!).some((key) =>
          key.startsWith("bow")
        )
      ).toBe(false);
    if (scenario.name === "protect_unseen_escape")
      expect(
        Object.keys(candidate.questions["activity"]!.options).some((key) =>
          key.startsWith("attacker")
        )
      ).toBe(false);
    expect(() =>
      resolveOption(candidate, {
        answers: { activity: { choice: "invented", confidence: 1 } },
        inputTokens: 0,
      })
    ).toThrow("INVALID_DECISION");
  });
