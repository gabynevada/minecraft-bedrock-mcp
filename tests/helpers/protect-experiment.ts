import { configuredJevModel } from "../../src/controller/jev.js";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { arch, platform, release } from "node:os";

export type Json = Record<string, unknown>;
export const object = (value: unknown): Json =>
  value !== null && typeof value === "object" ? (value as Json) : {};
const finite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
export function boundedInteger(
  value: string | undefined,
  fallback: number,
  maximum: number,
  name: string
) {
  const n = Number(value ?? fallback);
  if (!Number.isInteger(n) || n < 1 || n > maximum)
    throw new Error(`${name} must be an integer from 1 to ${maximum}`);
  return n;
}
export function blockedOrder(pairs: number, seed: number) {
  let state = seed >>> 0;
  const rows: Array<{ block: number; variant: "baseline" | "followup" }> = [];
  for (let block = 1; block <= pairs; block++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const variants =
      state < 0x80000000
        ? (["baseline", "followup"] as const)
        : (["followup", "baseline"] as const);
    for (const variant of variants) rows.push({ block, variant });
  }
  return rows;
}
const digest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
export function provenance() {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "src",
      "behavior-pack/src",
      "behavior-pack/scripts",
      "tests/bds/protect-wave.ts",
      "tests/bds/protect-batch.ts",
      "tests/helpers/protect-experiment.ts",
      "tests/helpers/mcp-result.ts",
      "package.json",
      "bun.lock",
    ],
    { encoding: "utf8" }
  )
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort();
  const hashes = Object.fromEntries(
    files.map((path) => [path, digest(readFileSync(path))])
  );
  const group = (prefix: string) =>
    digest(
      JSON.stringify(
        Object.fromEntries(
          Object.entries(hashes).filter(([path]) => path.startsWith(prefix))
        )
      )
    );
  return {
    revision: execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim(),
    working_diff_sha256: digest(
      execFileSync("git", [
        "diff",
        "--binary",
        "HEAD",
        "--",
        "src",
        "behavior-pack",
        "tests/bds",
        "tests/helpers/protect-experiment.ts",
        "tests/helpers/mcp-result.ts",
      ])
    ),
    files: hashes,
    source_sha256: group("src/"),
    pack_sha256: group("behavior-pack/scripts/"),
    prompt_sha256: digest(
      JSON.stringify([
        hashes["src/controller/tactical-prompts.ts"],
        hashes["src/controller/shield-followup.ts"],
      ])
    ),
    schema_sha256: digest(
      JSON.stringify([
        hashes["src/agent/protocol.ts"],
        hashes["src/controller/protect-policy.ts"],
        hashes["src/controller/hunt-policy.ts"],
        hashes["src/controller/goals.ts"],
      ])
    ),
    configured_model: configuredJevModel(),
    configured_model_source:
      "local environment/default; resolved model must come from runtime telemetry",
    deployment: process.env["PROTECT_DEPLOYMENT_MANIFEST"]
      ? {
          path: process.env["PROTECT_DEPLOYMENT_MANIFEST"],
          sha256: digest(
            readFileSync(process.env["PROTECT_DEPLOYMENT_MANIFEST"]!)
          ),
        }
      : null,
    deployment_note:
      "Local source hashes do not establish which bridge/pack is deployed. Attach the verified deployment manifest.",
    host: {
      platform: platform(),
      arch: arch(),
      release: release(),
      bun: Bun.version,
    },
  };
}
export async function timed<T>(run: () => Promise<T>) {
  const started_at = Date.now(),
    started_monotonic_ms = performance.now();
  const value = await run();
  return {
    value,
    interval: {
      started_at,
      finished_at: Date.now(),
      started_monotonic_ms,
      finished_monotonic_ms: performance.now(),
      native_tick: finite(object(value)["tick"]) ?? null,
    },
  };
}
const median = (values: number[]) => {
  const a = [...values].sort((a, b) => a - b),
    i = Math.floor(a.length / 2);
  return a.length ? (a.length % 2 ? a[i]! : (a[i - 1]! + a[i]!) / 2) : null;
};
const counts = (goal: Json) => ({
  model_calls: finite(goal["model_calls"]) ?? null,
  input_tokens: finite(goal["input_tokens"]) ?? null,
});
const difference = (
  after: ReturnType<typeof counts>,
  before: ReturnType<typeof counts>
) => ({
  model_calls:
    after.model_calls === null || before.model_calls === null
      ? null
      : Math.max(0, after.model_calls - before.model_calls),
  input_tokens:
    after.input_tokens === null || before.input_tokens === null
      ? null
      : Math.max(0, after.input_tokens - before.input_tokens),
});
export function trialSummary(report: Json) {
  const samples = (
    Array.isArray(report["samples"]) ? report["samples"] : []
  ).map(object);
  const last = samples[samples.length - 1] ?? {};
  const waves = (Array.isArray(report["waves"]) ? report["waves"] : []).map(
    object
  );
  const lastWave = waves[waves.length - 1];
  const allWavesSpawned = !report["reinforcements"] || waves.length >= 2;
  const lastWaveElapsed =
    lastWave &&
    finite(lastWave["finished_monotonic_ms"]) !== undefined &&
    finite(report["combat_started_monotonic_ms"]) !== undefined
      ? Number(lastWave["finished_monotonic_ms"]) -
        Number(report["combat_started_monotonic_ms"])
      : report["reinforcements"]
        ? 15000
        : 0;
  const clear = allWavesSpawned
    ? samples.find(
        (s) =>
          (finite(s["elapsed_ms"]) ?? 0) >= lastWaveElapsed &&
          s["enemies_remaining"] === 0 &&
          s["ward_lifecycle"] === "alive" &&
          s["guardian_lifecycle"] === "alive"
      )
    : undefined;
  const candidates = [
    report["final_goal"],
    ...[...samples].reverse().map((s) => s["goal"]),
    report["preflight"],
  ].map(object);
  const finalGoal =
    candidates.find(
      (g) =>
        finite(g["model_calls"]) !== undefined ||
        finite(g["input_tokens"]) !== undefined
    ) ?? {};
  const finalCounters = object(report["final_goal"]);
  const costsComplete =
    finite(finalCounters["model_calls"]) !== undefined &&
    finite(finalCounters["input_tokens"]) !== undefined;

  const preflight = counts(object(report["preflight"])),
    total = counts(finalGoal),
    atClear = clear ? counts(object(clear["goal"])) : total;
  const progress = object(finalGoal["protection"]);
  const cleanup = (
    Array.isArray(report["cleanup"]) ? report["cleanup"] : []
  ).map(object);
  const minima = (key: string) => {
    const values = samples
      .map((s) => finite(s[key]))
      .filter((v): v is number => v !== undefined);
    return values.length ? Math.min(...values) : null;
  };
  const events = (Array.isArray(report["events"]) ? report["events"] : []).map(
    object
  );
  const decisions = events.filter((e) => e["kind"] === "decision_result");
  const models = [
    ...new Set(
      decisions
        .map((e) => object(e["details"])["model"])
        .filter((model): model is string => typeof model === "string")
    ),
  ];
  const decisionCosts: Record<
    string,
    { decisions: number; input_tokens: number }
  > = {};
  for (const event of decisions) {
    const details = object(event["details"]);
    const activity =
      typeof details["activity"] === "string" ? details["activity"] : "unknown";
    const cost = (decisionCosts[activity] ??= {
      decisions: 0,
      input_tokens: 0,
    });
    cost.decisions++;
    cost.input_tokens += finite(details["input_tokens"]) ?? 0;
  }
  const funnel = object(progress["shield_metrics"]);
  return {
    clear_both_alive:
      Boolean(clear) &&
      report["stop_reason"] === "OBSERVATION_WINDOW_COMPLETE" &&
      !report["error"] &&
      last["enemies_remaining"] === 0 &&
      last["ward_lifecycle"] === "alive" &&
      last["guardian_lifecycle"] === "alive",
    ward_survived: last["ward_lifecycle"] === "alive",
    guardian_survived: last["guardian_lifecycle"] === "alive",
    observed_clear: Boolean(clear),
    measurement_complete:
      report["stop_reason"] === "OBSERVATION_WINDOW_COMPLETE" &&
      !report["error"],
    sampled_clear_ms: clear ? (finite(clear["elapsed_ms"]) ?? null) : null,
    minimum_ward_health: minima("ward_health"),
    minimum_guardian_health: minima("guardian_health"),
    stop_reason: report["stop_reason"] ?? "INCOMPLETE",
    error: report["error"] ?? null,
    observer_errors: report["observer_errors"] ?? [],
    cleanup_ok:
      cleanup.length > 0 && cleanup.every((c) => c["success"] === true),
    exposure: {
      funnel: progress["shield_metrics"] ?? null,
      opportunities:
        finite(funnel["gaps"]) ??
        finite(progress["shield_followup_opportunities"]) ??
        null,
      followups:
        finite(progress["shield_followups"]) ??
        (report["shield_followup"] === false || finite(funnel["results"]) === 0
          ? 0
          : null),
    },
    costs_complete: costsComplete,
    cost_evidence: costsComplete
      ? "final goal counters"
      : "latest available counters are observed lower bounds; missing counters remain null",
    costs: {
      precombat: preflight,
      combat_until_first_clear_or_end: difference(atClear, preflight),
      postcombat: clear
        ? difference(total, atClear)
        : { model_calls: 0, input_tokens: 0 },
      total,
    },
    phase_cost_note:
      "Sample-boundary approximations; recovery and calm cannot be separated without decision telemetry.",
    decision_activity_costs: decisionCosts,
    captured_decision_events: decisions.length,
    event_coverage_note:
      "Captured bounded telemetry rings may omit events between polls; compare captured decisions with goal counters.",
    resolved_models: models,
    resolved_model: models.length === 1 ? models[0] : null,
  };
}
export function wilson(successes: number, trials: number) {
  if (!trials) return null;
  const z = 1.959963984540054,
    p = successes / trials,
    denominator = 1 + (z * z) / trials;
  const center = (p + (z * z) / (2 * trials)) / denominator;
  const radius =
    (z * Math.sqrt((p * (1 - p)) / trials + (z * z) / (4 * trials * trials))) /
    denominator;
  return {
    lower: Math.max(0, center - radius),
    upper: Math.min(1, center + radius),
    confidence: 0.95,
    method: "Wilson; descriptive unpaired interval, not causal evidence",
  };
}
export function summarizeTrials(reports: Json[]) {
  const trials = reports.map(trialSummary);
  return {
    trials: trials.length,
    clear_both_alive: trials.filter((t) => t.clear_both_alive).length,
    clearance_interval: wilson(
      trials.filter((t) => t.clear_both_alive).length,
      trials.length
    ),
    ward_survived: trials.filter((t) => t.ward_survived).length,
    guardian_survived: trials.filter((t) => t.guardian_survived).length,
    missing_or_failed_reports: trials.filter(
      (t) => t.error || t.stop_reason === "INCOMPLETE"
    ).length,
    successful_clear_median_ms: median(
      trials
        .filter((t) => t.clear_both_alive)
        .map((t) => t.sampled_clear_ms!)
        .filter((v) => v !== null)
    ),
    minimum_ward_health_median: median(
      trials
        .map((t) => t.minimum_ward_health)
        .filter((v): v is number => v !== null)
    ),
    minimum_guardian_health_median: median(
      trials
        .map((t) => t.minimum_guardian_health)
        .filter((v): v is number => v !== null)
    ),
    trials_with_opportunity: trials.filter(
      (t) => (t.exposure.opportunities ?? 0) > 0
    ).length,
    opportunities: trials.reduce(
      (n, t) => n + (t.exposure.opportunities ?? 0),
      0
    ),
    followups: trials.reduce((n, t) => n + (t.exposure.followups ?? 0), 0),
    exposure_missing_trials: trials.filter(
      (t) => t.exposure.opportunities === null
    ).length,
    shield_funnel: Object.fromEntries(
      [
        "offered",
        "selected",
        "started",
        "completed",
        "native_shield_started",
        "native_shield_completed",
        "gaps",
        "valid_windows",
        "dispatched",
        "results",
      ].map((key) => [
        key,
        {
          count: trials.reduce(
            (n, t) => n + (finite(object(t.exposure.funnel)[key]) ?? 0),
            0
          ),
          missing_trials: trials.filter(
            (t) => finite(object(t.exposure.funnel)[key]) === undefined
          ).length,
        },
      ])
    ),
    cleanup_failures: trials.filter((t) => !t.cleanup_ok).length,
    cost_missing_trials: trials.filter((t) => !t.costs_complete).length,
    cost_totals_complete: trials.every((t) => t.costs_complete),
    cost_note:
      "Totals are observed lower bounds when final counters are missing; null means no known counters.",
    costs: Object.fromEntries(
      (
        [
          "precombat",
          "combat_until_first_clear_or_end",
          "postcombat",
          "total",
        ] as const
      ).map((phase) => [
        phase,
        Object.fromEntries(
          (["model_calls", "input_tokens"] as const).map((metric) => {
            const known = trials
              .map((t) => t.costs[phase][metric])
              .filter((v): v is number => v !== null);
            return [
              metric,
              known.length ? known.reduce((sum, n) => sum + n, 0) : null,
            ];
          })
        ),
      ])
    ),
  };
}
