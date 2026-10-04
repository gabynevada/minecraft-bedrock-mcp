import { bdsSuites } from "./suite-manifest.js";

const selected = (process.env["BDS_TEST_PROFILES"] ?? "core")
  .split(",")
  .filter(Boolean);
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
let failed = false;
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
  const started = performance.now();
  const subprocess = Bun.spawn([process.execPath, suite.path], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: process.env,
  });
  const exitCode = await subprocess.exited;
  receipts.push({
    ...suite,
    exitCode,
    durationMs: Math.round(performance.now() - started),
    status: exitCode === 0 ? "passed" : "failed",
  });
  if (exitCode !== 0) failed = true;
}
const output =
  process.env["BDS_SUITE_REPORT"] ?? "/tmp/mcp-bds-suite-results.json";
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
console.log(`BDS suite report: ${output}`);
process.exit(failed ? 1 : 0);
