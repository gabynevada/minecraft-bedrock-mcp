/** Paid opt-in combat rubric A/B. Fixtures are authored preferences, not proof
 * of superior game outcomes. Native candidate/guard correctness is separate.
 * Defaults: development split, two option orders, one trial = 36 requests.
 * Held-out split is evaluated after the candidate is fixed; never tune on it.
 * TYPESAFE_API_KEY stays in the environment. No world mutation. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import {
  configuredJevModel,
  JevDecisionProvider,
  type ChoiceQuestion,
} from "../../src/controller/jev.js";
import { resolveOption } from "../../src/controller/tactical.js";
import {
  combatScenarios,
  combatScenarioFixture,
  combatScenarioPlan,
} from "../fixtures/jev-combat-scenarios.js";
const key = process.env["TYPESAFE_API_KEY"];
assert(key, "TYPESAFE_API_KEY required");
const split = process.env["JEV_EVAL_SPLIT"] ?? "development";
assert(["development", "held_out"].includes(split), "Invalid split");
const trials = Number(process.env["JEV_EVAL_TRIALS"] ?? 1);
assert(
  Number.isInteger(trials) && trials >= 1 && trials <= 2,
  "Trials bounded to one or two"
);
const provider = new JevDecisionProvider({
  apiKey: key,
  model: configuredJevModel(),
  timeoutMs: 2000,
});
const rows: Array<{
  scenario: string;
  split: string;
  trial: number;
  order: number;
  variant: string;
  expected: string;
  tactical_match: boolean;
  selection_valid: boolean;
  elapsed_ms: number;
  input_tokens: number;
  selected?: unknown;
  error?: string;
}> = [];
for (const scenario of combatScenarios.filter((s) => s.split === split)) {
  for (let trial = 0; trial < trials; trial++)
    for (const order of [0, 1]) {
      const fixture = combatScenarioFixture(scenario);
      for (const variant of (trial + order) % 2
        ? ["combat", "baseline"]
        : ["baseline", "combat"]) {
        const plan = combatScenarioPlan(
          scenario,
          variant === "combat",
          fixture
        );
        const questions: Record<string, ChoiceQuestion> = Object.fromEntries(
          Object.entries(plan.questions).map(([id, q]) => [
            id,
            {
              ...q,
              options: Object.fromEntries(
                order
                  ? Object.entries(q.options).reverse()
                  : Object.entries(q.options)
              ),
            },
          ])
        );
        const start = performance.now();
        let selected: unknown,
          error: string | undefined,
          valid = false,
          match = false,
          tokens = 0;
        try {
          const batch = await provider.evaluate(
            { observation: plan.state, feedback: fixture.feedback },
            questions,
            new AbortController().signal
          );
          tokens = batch.inputTokens;
          const option = resolveOption(plan, batch);
          valid = true;
          match = fixture.expected(option);
          selected = {
            activity: batch.answers["activity"]!.choice,
            choice: batch.answers[batch.answers["activity"]!.choice]!.choice,
            phase: option.phase,
            item: option.item?.capability,
            kind: option.input?.behavior?.kind,
            style: option.input?.behavior?.style,
            target: option.input?.entity_id,
          };
        } catch (e) {
          error = e instanceof Error ? e.message : "EVALUATION_FAILED";
        }
        rows.push({
          scenario: scenario.name,
          split,
          trial,
          order,
          variant,
          expected: fixture.expectation,
          tactical_match: match,
          selection_valid: valid,
          elapsed_ms: performance.now() - start,
          input_tokens: tokens,
          ...(selected ? { selected } : {}),
          ...(error ? { error } : {}),
        });
        writeFileSync(
          `/tmp/jev-combat-${split}.json`,
          JSON.stringify(rows, null, 2),
          { mode: 0o600 }
        );
      }
    }
}
const mean = (x: number[]) => x.reduce((sum, v) => sum + v, 0) / x.length;
for (const variant of ["baseline", "combat"]) {
  const group = rows.filter((r) => r.variant === variant);
  console.log(
    JSON.stringify({
      split,
      variant,
      count: group.length,
      tactical_matches: group.filter((r) => r.tactical_match).length,
      valid_selections: group.filter((r) => r.selection_valid).length,
      mean_latency_ms: mean(group.map((r) => r.elapsed_ms)),
      mean_input_tokens: mean(group.map((r) => r.input_tokens)),
      cases: combatScenarios
        .filter((s) => s.split === split)
        .map((s) => ({
          name: s.name,
          matches: group.filter(
            (r) => r.scenario === s.name && r.tactical_match
          ).length,
          selected: group
            .filter((r) => r.scenario === s.name)
            .map((r) => r.selected ?? r.error),
        })),
    })
  );
}
