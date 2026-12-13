/** Paid opt-in: one burst of sixteen decisions; no world mutations. */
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
import { promptFixture } from "../fixtures/jev-prompt-fixtures.js";
const key = process.env["TYPESAFE_API_KEY"];
assert(key, "TYPESAFE_API_KEY required");
let active = 0,
  peak = 0,
  calls = 0;
const starts: number[] = [];
const began = performance.now();
const instrumented = (async (
  input: string | URL | Request,
  init?: RequestInit
) => {
  calls++;
  starts.push(performance.now() - began);
  peak = Math.max(peak, ++active);
  try {
    return await fetch(input, init);
  } finally {
    active--;
  }
}) as unknown as typeof fetch;
const provider = new JevDecisionProvider({
  apiKey: key,
  model: configuredJevModel(),
  fetch: instrumented,
});
const plan = protectPlan(
  protectGoalSchema.parse({ type: "protect", player_entity_id: "ward" }),
  promptFixture("melee")
);
const deadline = Date.now() + 1500;
const results = await Promise.all(
  Array.from({ length: 16 }, async (_, i) => {
    const start = performance.now();
    try {
      const result = await provider.evaluate(
        plan.state,
        plan.questions,
        new AbortController().signal,
        { agentId: `fixture-${i}`, priority: "combat", deadline }
      );
      return {
        agent: i,
        elapsed_ms: performance.now() - start,
        input_tokens: result.inputTokens,
        success: true,
      };
    } catch (e) {
      return {
        agent: i,
        elapsed_ms: performance.now() - start,
        success: false,
        error: e instanceof Error ? e.message : "FAILED",
      };
    }
  })
);
const report = {
  requests: 16,
  http_calls: calls,
  peak_http_inflight: peak,
  elapsed_ms: performance.now() - began,
  successes: results.filter((r) => r.success).length,
  input_tokens: results.reduce((total, r) => total + (r.input_tokens ?? 0), 0),
  starts_ms: starts,
  results,
};
writeFileSync("/tmp/jev-scheduler-live.json", JSON.stringify(report, null, 2), {
  mode: 0o600,
});
console.log(JSON.stringify(report));

assert.equal(
  report.peak_http_inflight,
  4,
  "Expected four concurrent admissions"
);
assert.equal(
  report.http_calls,
  16,
  "Every request should be admitted exactly once"
);
assert.equal(
  report.successes,
  16,
  "Every request should finish before its deadline"
);
