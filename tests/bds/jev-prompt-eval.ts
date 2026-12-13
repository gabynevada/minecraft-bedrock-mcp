import { historicalPrompts } from "../fixtures/tactical-prompt-baselines.js";
/** Paid opt-in A/B: 36 requests maximum, interleaved variants on fixed states.
 * Run with TYPESAFE_API_KEY in the environment. No in-game mutation.
 * Both variants are historical benchmark fixtures; compact prompts were
 * rejected and are not deployed. Production retains the established combat instructions. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import {
  configuredJevModel,
  JevDecisionProvider,
} from "../../src/controller/jev.js";
import {
  protectGoalSchema,
  protectPlan,
} from "../../src/controller/protect-policy.js";
import { huntGoalSchema, huntPlan } from "../../src/controller/hunt-policy.js";
import { resolveOption } from "../../src/controller/tactical.js";
import {
  promptFixture,
  huntPromptFixture,
} from "../fixtures/jev-prompt-fixtures.js";

const key = process.env["TYPESAFE_API_KEY"];
assert(key, "TYPESAFE_API_KEY required for opt-in paid evaluation");
const provider = new JevDecisionProvider({
  apiKey: key,
  model: configuredJevModel(),
  timeoutMs: 2000,
});
const reports: Array<{
  goal: string;
  kind: string;
  trial: number;
  mode: string;
  elapsed_ms: number;
  input_tokens: number;
  prompt_bytes: number;
  passed: boolean;
  selected?: unknown;
  error?: string;
}> = [];
for (const goal of ["protect", "hunt"] as const) {
  for (const kind of ["melee", "bow", "heal"] as const) {
    for (let trial = 0; trial < 3; trial++) {
      // Alternate order to reduce warmup/order bias; refresh identical timestamps per pair.
      const view =
        goal === "protect" ? promptFixture(kind) : huntPromptFixture(kind);
      for (const mode of trial % 2
        ? ["compact", "baseline"]
        : ["baseline", "compact"]) {
        const canonical =
          goal === "protect"
            ? protectPlan(
                protectGoalSchema.parse({
                  type: "protect",
                  player_entity_id: "ward",
                }),
                view
              )
            : huntPlan(
                huntGoalSchema.parse({ type: "hunt", players: ["Quarry"] }),
                view,
                { index: 0, searched: {}, blocked: "attacker" }
              );
        const plan = historicalPrompts(
          canonical,
          goal,
          mode === "compact" ? "compact" : "baseline"
        );
        const start = performance.now();
        let tokens = 0,
          selected: unknown,
          error: string | undefined;
        try {
          const batch = await provider.evaluate(
            plan.state,
            plan.questions,
            new AbortController().signal
          );
          tokens = batch.inputTokens;
          const option = resolveOption(plan, batch);
          selected = {
            phase: option.phase,
            item: option.item?.capability,
            action: option.input?.behavior?.kind,
          };
          assert.equal(
            option.item?.capability,
            kind === "heal" ? "healing" : kind,
            "Fixture appropriate inventory item required"
          );
          assert.ok(option.input, "Must choose an executable permitted bundle");
        } catch (e) {
          error = e instanceof Error ? e.message : "EVALUATION_FAILED";
        }
        reports.push({
          goal,
          kind,
          trial,
          mode,
          elapsed_ms: performance.now() - start,
          input_tokens: tokens,
          prompt_bytes: JSON.stringify(plan.questions).length,
          passed: !error,
          ...(selected ? { selected } : {}),
          ...(error ? { error } : {}),
        });
        writeFileSync(
          "/tmp/jev-prompt-eval.json",
          JSON.stringify(reports, null, 2),
          { mode: 0o600 }
        );
      }
    }
  }
}
const average = (values: number[]) =>
  values.reduce((a, b) => a + b, 0) / values.length;
for (const goal of ["protect", "hunt"])
  for (const mode of ["baseline", "compact"]) {
    const rows = reports.filter((r) => r.goal === goal && r.mode === mode);
    console.log(
      JSON.stringify({
        goal,
        mode,
        requests: rows.length,
        passed: rows.filter((r) => r.passed).length,
        mean_latency_ms: average(rows.map((r) => r.elapsed_ms)),
        mean_input_tokens: average(rows.map((r) => r.input_tokens)),
        mean_prompt_bytes: average(rows.map((r) => r.prompt_bytes)),
        failures: rows
          .filter((r) => !r.passed)
          .map((r) => ({ kind: r.kind, error: r.error })),
      })
    );
  }
