/** Sequential disposable-world trials of the deployed standard protect behavior. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  boundedInteger,
  object,
  provenance,
  summarizeTrials,
  trialSummary,
  type Json,
} from "../helpers/protect-experiment.js";

const trials = boundedInteger(
  process.env["PROTECT_BATCH_TRIALS"],
  8,
  100,
  "PROTECT_BATCH_TRIALS"
);
const maxCalls = boundedInteger(
  process.env["PROTECT_MAX_MODEL_CALLS"],
  60,
  600,
  "PROTECT_MAX_MODEL_CALLS"
);
const out = resolve(
  process.env["PROTECT_BATCH_DIR"] ??
    `/tmp/protect-batch-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
);
mkdirSync(out);
const order = Array.from({ length: trials }, (_, i) => ({
  block: i + 1,
  variant: "standard",
}));
const stopFile = process.env["PROTECT_STOP_FILE"] ?? join(out, "STOP");
const settings = {
  PROTECT_ENCOUNTER: process.env["PROTECT_ENCOUNTER"] ?? "trio",
  PROTECT_DEFENSIVE_MOVEMENT:
    process.env["PROTECT_DEFENSIVE_MOVEMENT"] ?? "false",
  PROTECT_SHIELD: process.env["PROTECT_SHIELD"] ?? "true",
  PROTECT_RENDER: process.env["PROTECT_RENDER"] ?? "measurement",
  PROTECT_WINDOW_MS: process.env["PROTECT_WINDOW_MS"] ?? "45000",
  PROTECT_MAX_MODEL_CALLS: String(maxCalls),
};
const manifest = {
  created_at: Date.now(),
  trials,
  maximum_model_calls: trials * maxCalls,
  stop_file: stopFile,
  settings,
  order,
  provenance: provenance(),
};
writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2), {
  flag: "wx",
  mode: 0o600,
});
const rows: Json[] = [],
  reports: { variant: string; report: Json }[] = [];
let aborted: string | undefined;
const save = () =>
  writeFileSync(
    join(out, "comparison.json"),
    JSON.stringify(
      {
        manifest: join(out, "manifest.json"),
        planned_trials: order.length,
        completed_trials: rows.length,
        aborted: aborted ?? null,
        unexecuted_assignments: order.slice(rows.length),
        rows,
        summary: Object.fromEntries(
          ["standard"].map((variant) => [
            variant,
            summarizeTrials(
              reports.filter((r) => r.variant === variant).map((r) => r.report)
            ),
          ])
        ),
        interpretation:
          "Shield follow-up is standard protect behavior. Zero follow-up exposure is inconclusive. Report all assigned executed trials; unexecuted trials remain explicitly listed. No survival benefit follows from option-validity or mechanism acceptance.",
      },
      null,
      2
    ),
    { mode: 0o600 }
  );
save();
for (const [index, assignment] of order.entries()) {
  if (existsSync(stopFile)) {
    aborted = `Stop file found before trial ${index + 1}; completed trial cleanup is preserved.`;
    save();
    break;
  }
  const directory = join(
    out,
    `${String(index + 1).padStart(3, "0")}-${assignment.variant}`
  );
  const log = Bun.file(join(out, `${String(index + 1).padStart(3, "0")}.log`));
  const processHandle = Bun.spawn(["bun", "tests/bds/protect-wave.ts"], {
    env: {
      ...process.env,
      ...settings,
      PROTECT_OUTPUT_DIR: directory,
    },
    stdout: log,
    stderr: log,
  });
  const exitCode = await processHandle.exited;
  let report: Json;
  try {
    report = object(
      JSON.parse(readFileSync(join(directory, "report.json"), "utf8"))
    );
  } catch (error) {
    report = {
      error: `Missing/unreadable report: ${String(error)}`,
      samples: [],
      cleanup: [],
    };
  }
  reports.push({ variant: assignment.variant, report });
  const summary = trialSummary(report);
  rows.push({
    trial: index + 1,
    ...assignment,
    exit_code: exitCode,
    report: join(directory, "report.json"),
    summary,
  });
  // Combat failures stay in the denominator and do not cause replacements.
  // Uncertain cleanup stops reuse of the one shared world.
  if (!summary.cleanup_ok)
    aborted =
      "Cleanup was incomplete; inspect retained evidence before another trial.";
  save();
  if (aborted) break;
}
console.log(`COMPARISON ${join(out, "comparison.json")}`);
if (aborted) process.exitCode = 1;
