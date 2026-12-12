import { bdsSuites } from "./suite-manifest.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const selected = (process.env["BDS_TEST_PROFILES"] ?? "core")
  .split(",")
  .map((profile) => profile.trim())
  .filter(Boolean);
if (!selected.length) throw new Error("Select at least one BDS profile");
const known = new Set(bdsSuites.map((suite) => String(suite.profile)));
for (const profile of selected)
  if (!known.has(profile)) throw new Error(`Unknown BDS profile: ${profile}`);
const receipts: Array<{
  id: string;
  profile: string;
  status: string;
  exitCode?: number;
  durationMs?: number;
  requires: string;
}> = [];
const artifactDir =
  process.env["BDS_ARTIFACT_DIR"] ??
  (selected.includes("performance") ? "/tmp/mcp-bds-performance" : undefined);
if (artifactDir) await mkdir(artifactDir, { recursive: true });
const output =
  process.env["BDS_SUITE_REPORT"] ?? "/tmp/mcp-bds-suite-results.json";
async function report() {
  await Bun.write(
    output,
    JSON.stringify(
      {
        profiles: selected,
        receipts,
        note: "Suite pass does not erase reported optional checks skipped inside basic. Set BDS_REQUIRE_BOT=1 to require its network player.",
      },
      null,
      2
    ) + "\n"
  );
}
let failed = false;
await report();
for (const suite of bdsSuites) {
  if (!selected.includes(suite.profile)) {
    receipts.push({ ...suite, status: "not_selected" });
    continue;
  }
  if (failed) {
    receipts.push({ ...suite, status: "not_run_after_failure" });
    continue;
  }
  console.log(`RUN ${suite.id}: ${suite.requires}`);
  const suiteOutput = artifactDir ? join(artifactDir, suite.id) : undefined;
  if (suiteOutput) await mkdir(suiteOutput, { recursive: true });
  const started = performance.now();
  let exitCode: number;
  try {
    const evidence =
      suite.profile === "performance"
        ? await import("./performance-evidence.js")
        : undefined;
    const before = await evidence?.snapshot();
    const subprocess = Bun.spawn([process.execPath, suite.path], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      env: {
        ...process.env,
        ...(suiteOutput
          ? {
              MC_SHOTS: suiteOutput,
              MC_CAMERA_OUTPUT: suiteOutput,
              MCP_TEST_OUTPUT: suiteOutput,
              MC_REGION_OUTPUT: suiteOutput,
              MC_CONCURRENT_OUTPUT: suiteOutput,
              MC_SHARED_OUTPUT: suiteOutput,
            }
          : {}),
      },
    });
    exitCode = await subprocess.exited;
    if (evidence && before && suiteOutput && exitCode === 0)
      await evidence.savePerformance(suiteOutput, before);
  } catch (error) {
    console.error(error);
    exitCode = 1;
  }
  receipts.push({
    ...suite,
    exitCode,
    durationMs: Math.round(performance.now() - started),
    status: exitCode === 0 ? "passed" : "failed",
  });
  if (exitCode !== 0) failed = true;
  await report();
}
await report();
console.log(`BDS suite report: ${output}`);
process.exit(failed ? 1 : 0);
