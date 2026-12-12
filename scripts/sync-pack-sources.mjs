/**
 * The bridge owns these engine-independent sources. Copy them into the pack's
 * deployable source tree, rewriting only its flat relative import paths.
 * Run with --check to detect stale generated sources without changing files.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const sources = [
  ["src/transport/task-protocol.ts", "behavior-pack/src/task-protocol.ts"],
  ["src/utils/constants/scan-limits.ts", "behavior-pack/src/scan-limits.ts"],
  ["src/agent/protocol.ts", "behavior-pack/src/agent-protocol.ts"],
  ["src/jobs/protocol.ts", "behavior-pack/src/job-protocol.ts"],
  ["src/jobs/engine.ts", "behavior-pack/src/job-engine.ts"],
  ["src/types/block-writes.ts", "behavior-pack/src/block-writes.ts"],
];
const check = process.argv.includes("--check");
let stale = false;
for (const [source, destination] of sources) {
  const content = readFileSync(new URL(source, root), "utf8")
    .replaceAll('"../agent/protocol.js"', '"./agent-protocol.js"')
    .replaceAll('"../jobs/protocol.js"', '"./job-protocol.js"')
    .replaceAll('"../types/block-writes.js"', '"./block-writes.js"')
    .replaceAll('"./protocol.js"', '"./job-protocol.js"');
  const expected = `// Generated from ${source} by scripts/sync-pack-sources.mjs. Do not edit.\n${content}`;
  const target = new URL(destination, root);
  let actual;
  try {
    actual = readFileSync(target, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (actual === expected) continue;
  if (check) {
    console.error(`Stale generated source: ${fileURLToPath(target)}`);
    stale = true;
  } else {
    writeFileSync(target, expected);
  }
}
if (stale) {
  console.error("Run npm --prefix behavior-pack run build to regenerate.");
  process.exitCode = 1;
}
