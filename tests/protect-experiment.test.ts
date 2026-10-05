import { expect, test } from "bun:test";
import {
  blockedOrder,
  boundedInteger,
  summarizeTrials,
  trialSummary,
  timed,
  wilson,
} from "./helpers/protect-experiment.js";

test("seeded blocks preserve paired assignment and reproduce order", () => {
  const order = blockedOrder(20, 42);
  expect(order).toEqual(blockedOrder(20, 42));
  expect(order).not.toEqual(blockedOrder(20, 43));
  for (let i = 0; i < order.length; i += 2) {
    expect(order[i]!.block).toBe(order[i + 1]!.block);
    expect(new Set([order[i]!.variant, order[i + 1]!.variant]).size).toBe(2);
  }
});
test("trial and model budgets reject invalid and unbounded values", () => {
  for (const value of ["0", "-1", "Infinity", "1.5", "601", "no"])
    expect(() => boundedInteger(value, 60, 600, "budget")).toThrow();
  expect(boundedInteger(undefined, 60, 600, "budget")).toBe(60);
});
const sample = (
  elapsed_ms: number,
  enemies_remaining: number,
  guardian_health: number,
  calls: number
) => ({
  elapsed_ms,
  enemies_remaining,
  guardian_health,
  ward_health: 18,
  ward_lifecycle: "alive",
  guardian_lifecycle: guardian_health > 0 ? "alive" : "dead",
  goal: { model_calls: calls, input_tokens: calls * 100 },
});
const passing = {
  samples: [
    sample(1000, 1, 10, 3),
    sample(2000, 0, 8, 4),
    sample(4000, 0, 12, 6),
  ],
  preflight: { model_calls: 1, input_tokens: 100 },
  final_goal: {
    model_calls: 6,
    input_tokens: 600,
    protection: { shield_followup_opportunities: 0, shield_followups: 0 },
  },
  cleanup: [{ success: true }],
  stop_reason: "OBSERVATION_WINDOW_COMPLETE",
};
test("all assigned results retain deaths and missing reports, with conditional clearance and separate costs", () => {
  const failed = {
    ...passing,
    samples: [sample(1000, 1, 0, 2)],
    final_goal: { model_calls: 2, input_tokens: 200 },
    stop_reason: "GUARDIAN_DIED",
  };
  const result = summarizeTrials([passing, failed, { error: "no report" }]);
  expect(result.trials).toBe(3);
  expect(result.clear_both_alive).toBe(1);
  expect(result.ward_survived).toBe(2);
  expect(result.successful_clear_median_ms).toBe(2000);
  expect(result.minimum_guardian_health_median).toBe(4);
  expect(result.exposure_missing_trials).toBe(2);
  expect(result.opportunities).toBe(0);
  expect(result.cleanup_failures).toBe(1);
  expect(trialSummary(passing).costs).toEqual({
    precombat: { model_calls: 1, input_tokens: 100 },
    combat_until_first_clear_or_end: { model_calls: 3, input_tokens: 300 },
    postcombat: { model_calls: 2, input_tokens: 200 },
    total: { model_calls: 6, input_tokens: 600 },
  });
});
test("death after sampled clearance does not count as both-alive success", () => {
  expect(
    trialSummary({
      ...passing,
      samples: [sample(2000, 0, 10, 4), sample(3000, 0, 0, 5)],
    }).clear_both_alive
  ).toBe(false);
});
test("read timing preserves separate clock domains and explicit absent native ticks", async () => {
  const record = await timed(async () => ({ tick: 123, health: 10 }));
  expect(record.interval.native_tick).toBe(123);
  expect(record.interval.finished_monotonic_ms).toBeGreaterThanOrEqual(
    record.interval.started_monotonic_ms
  );
  expect(
    (await timed(async () => ({ health: 10 }))).interval.native_tick
  ).toBeNull();
});

test("reinforcements require all waves and final clearance; early clearance does not partition later combat as idle", () => {
  const waves = {
    ...passing,
    reinforcements: true,
    waves: [{}, {}],
    samples: [
      sample(10000, 0, 14, 4),
      sample(16000, 2, 12, 5),
      sample(45000, 1, 8, 8),
    ],
  };
  const result = trialSummary(waves);
  expect(result.clear_both_alive).toBe(false);
  expect(result.observed_clear).toBe(false);
  expect(result.costs.postcombat.model_calls).toBe(0);
  expect(
    trialSummary({ ...waves, waves: [{}], samples: [sample(45000, 0, 8, 8)] })
      .clear_both_alive
  ).toBe(false);
  expect(
    trialSummary({
      ...waves,
      samples: [sample(10000, 0, 14, 4), sample(45000, 0, 8, 8)],
    }).sampled_clear_ms
  ).toBe(45000);
});
test("incomplete observation after clearance preserves the fact but is not success", () => {
  const result = trialSummary({
    ...passing,
    error: "observer failed after clear",
  });
  expect(result.observed_clear).toBe(true);
  expect(result.clear_both_alive).toBe(false);
  expect(result.measurement_complete).toBe(false);
});

test("success uncertainty remains wide at twenty trials", () => {
  expect(wilson(19, 20)!.lower).toBeCloseTo(0.764, 3);
  expect(wilson(19, 20)!.upper).toBeCloseTo(0.991, 3);
  expect(wilson(0, 0)).toBeNull();
});

test("missing final goal preserves latest known cost as lower bound, never zero", () => {
  const broken = {
    ...passing,
    final_goal: undefined,
    error: "observer lost data",
    samples: [sample(1000, 1, 10, 7), { elapsed_ms: 2000 }],
  };
  const summary = trialSummary(broken);
  expect(summary.costs.total).toEqual({ model_calls: 7, input_tokens: 700 });
  expect(summary.costs_complete).toBe(false);
  const aggregate = summarizeTrials([broken, { error: "no report" }]);
  expect(aggregate.cost_missing_trials).toBe(2);
  expect(aggregate.cost_totals_complete).toBe(false);
  expect(
    trialSummary({ error: "no report" }).costs.total.model_calls
  ).toBeNull();
  expect(summarizeTrials([{ error: "no report" }]).costs["total"]).toEqual({
    model_calls: null,
    input_tokens: null,
  });
});

test("zero settled window results establish zero candidate behavior followups", () => {
  const report = {
    ...passing,
    shield_followup: true,
    final_goal: {
      model_calls: 6,
      input_tokens: 600,
      protection: { shield_metrics: { results: 0 } },
    },
  };
  expect(trialSummary(report).exposure.followups).toBe(0);
});
test("positive window results do not substitute for missing candidate behavior followups", () => {
  const report = {
    ...passing,
    shield_followup: true,
    final_goal: {
      model_calls: 6,
      input_tokens: 600,
      protection: { shield_metrics: { results: 1 } },
    },
  };
  expect(trialSummary(report).exposure.followups).toBeNull();
});
test("baseline followup policy is disabled even if a measured window has results", () => {
  const report = {
    ...passing,
    shield_followup: false,
    final_goal: {
      model_calls: 6,
      input_tokens: 600,
      protection: { shield_metrics: { results: 1 } },
    },
  };
  expect(trialSummary(report).exposure.followups).toBe(0);
});
