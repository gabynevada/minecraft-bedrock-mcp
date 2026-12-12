/**
 * Read-workload baseline for the disposable local-test-world stack.
 * Run after bds.sh up --scene: bun tests/bds/tool-performance.ts
 * Samples whole-container CPU (including simulation/HTTP/measurement overhead),
 * not exclusive handler time. No blocks or entities are modified.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { McpTestClient } from "../helpers/mcp-client.js";

const exec = promisify(execFile);
const output = process.env["MC_PERF_OUTPUT"] ?? "/tmp/mc-tool-performance";
const samples = Number(process.env["MC_PERF_SAMPLES"] ?? 5);
const filter = new RegExp(process.env["MC_PERF_FILTER"] ?? "");
assert(Number.isInteger(samples) && samples >= 1 && samples <= 100);
const client = new McpTestClient(
  "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const compose = ["compose", "-f", "docker-compose.bds-e2e.yml"];
const services = ["minecraft-bedrock", "bridge"] as const;
const lease = `perf_${Date.now().toString(36)}`;
mkdirSync(output, { recursive: true });

interface Scenario {
  label: string;
  tool: string;
  args: Record<string, unknown>;
}
const small = {
  min: { x: 0, y: -61, z: 0 },
  max: { x: 15, y: -46, z: 15 },
};
const large = {
  min: { x: 0, y: -61, z: 0 },
  max: { x: 31, y: -30, z: 31 },
};
const scenarios: Scenario[] = [
  {
    label: "single-block",
    tool: "block_query",
    args: { op: "get", x: 0, y: -61, z: 0 },
  },
  {
    label: "get-many-12",
    tool: "block_query",
    args: {
      op: "get_many",
      locations: Array.from({ length: 12 }, (_, x) => ({ x, y: -61, z: 0 })),
    },
  },
  {
    label: "plan-cached-defaults",
    tool: "schematic",
    args: {
      action: "plan",
      transform: { rotation: 90 },
      regions: ["stone", "oak_log", "dirt", "glass", "sand", "iron_block"].map(
        (block, x) => ({ x, y: 0, z: 0, block })
      ),
    },
  },
  {
    label: "read-air-13824",
    tool: "block_query",
    args: {
      op: "read",
      format: "rle",
      bounds: { min: { x: 0, y: 100, z: 0 }, max: { x: 23, y: 123, z: 23 } },
    },
  },
  {
    label: "read-air-32768",
    tool: "block_query",
    args: {
      op: "read",
      format: "rle",
      bounds: { min: { x: 0, y: 100, z: 0 }, max: { x: 31, y: 131, z: 31 } },
    },
  },
  {
    label: "entity-count",
    tool: "entities",
    args: { op: "count", x: 8, y: -60, z: 8, maxDistance: 32 },
  },
  {
    label: "biome-get",
    tool: "biome",
    args: { op: "get", x: 0, y: -60, z: 0 },
  },
  {
    label: "find-4096",
    tool: "block_query",
    args: { op: "find", from: small.min, to: small.max, blockType: "stone" },
  },
  {
    label: "read-4096",
    tool: "block_query",
    args: { op: "read", bounds: small },
  },
  {
    label: "read-32768",
    tool: "block_query",
    args: { op: "read", bounds: large },
  },
  {
    label: "capture-4096",
    tool: "schematic",
    args: { action: "capture", bounds: small },
  },
  ...([32, 64] as const).flatMap((size) =>
    (["text", "image"] as const).map((format) => ({
      label: `survey-${size * size}-${format}`,
      tool: "scan",
      args: {
        action: "survey",
        bounds: { min: { x: 0, z: 0 }, max: { x: size - 1, z: size - 1 } },
        render: { format },
      },
    }))
  ),
  ...(["text", "image"] as const).map((format) => ({
    label: `inspect-4096-${format}`,
    tool: "scan",
    args: { action: "inspect", bounds: small, render: { format } },
  })),
  ...(["low", "medium", "high"] as const).map((quality) => ({
    label: `look-${quality}`,
    tool: "look",
    args: {
      x: 15.5,
      y: -58.4,
      z: 15.5,
      look_at_x: 4,
      look_at_y: -58,
      look_at_z: 3,
      quality,
    },
  })),
  {
    label: "batch-100-time-queries",
    tool: "batch",
    args: { commands: Array.from({ length: 100 }, () => "time query daytime") },
  },
];

async function cpuSnapshot() {
  return Promise.all(
    services.map(async (service) => {
      const { stdout } = await exec("docker", [
        ...compose,
        "exec",
        "-T",
        service,
        "cat",
        "/sys/fs/cgroup/cpu.stat",
      ]);
      const usec = Number(stdout.match(/^usage_usec (\d+)$/m)?.[1]);
      assert(Number.isFinite(usec), `No cgroup v2 CPU counter for ${service}`);
      return { service, usec, at: performance.now() };
    })
  );
}
async function measureCpu<T>(run: () => Promise<T>) {
  const before = await cpuSnapshot();
  const result = await run();
  const after = await cpuSnapshot();
  const cpu = after.map((current, i) => {
    const previous = before[i]!;
    return {
      service: current.service,
      cpuMs: (current.usec - previous.usec) / 1000,
      windowMs: current.at - previous.at,
    };
  });
  return { result, cpu };
}
async function call(scenario: Scenario) {
  const start = performance.now();
  const result = await client.callTool(scenario.tool, scenario.args);
  const ms = performance.now() - start;
  assert(!result.isError, `${scenario.label}: ${result.text}`);
  return { result, ms };
}
function percentile(values: number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1]!;
}
const rows: unknown[] = [];
const baseline: unknown[] = [];
const metadata = {
  recordedAt: new Date().toISOString(),
  revision: (await exec("git", ["rev-parse", "HEAD"])).stdout.trim(),
  bun: Bun.version,
  host: `${process.platform}/${process.arch}`,
  samples,
  warmupsPerScenario: 1,
  fixture: "local-test-world flat scene; no players; preloaded bounds",
  cpuScope:
    "Whole container; includes idle simulation and counter sampling. CPU windows differ slightly by container.",
};
function save() {
  writeFileSync(
    join(output, "results.json"),
    JSON.stringify({ metadata, baseline, rows }, null, 2)
  );
}
let acquired = false;
// Fail before contacting MCP if the disposable containers are not running.
await cpuSnapshot();
await client.connect();
try {
  await call({
    label: "load-bounds",
    tool: "execute_command",
    args: { command: `tickingarea add -16 -64 -16 63 -30 63 ${lease}` },
  });
  acquired = true;
  await delay(1000);
  baseline.push(await measureCpu(() => delay(5000)));
  save();
  for (const scenario of scenarios.filter((s) => filter.test(s.label))) {
    const warmup = await call(scenario);
    for (const [i, img] of warmup.result.images.entries())
      writeFileSync(
        join(output, `${scenario.label}-${i}.png`),
        Buffer.from(img.data, "base64")
      );
    const measurement = await measureCpu(async () => {
      const iterations = [];
      for (let i = 0; i < samples; i++) {
        const { result, ms } = await call(scenario);
        iterations.push({
          ms,
          responseBytes: Buffer.byteLength(JSON.stringify(result.raw)),
          structuredContent: result.raw.result?.["structuredContent"],
        });
      }
      return iterations;
    });
    const durations = measurement.result.map((r) => r.ms);
    const row = {
      ...scenario,
      medianMs: percentile(durations, 0.5),
      minMs: Math.min(...durations),
      maxMs: Math.max(...durations),
      cpu: measurement.cpu,
      iterations: measurement.result,
    };
    rows.push(row);
    save();
    console.log(
      JSON.stringify({
        label: row.label,
        medianMs: Math.round(row.medianMs),
        cpuMsPerCall: row.cpu.map((c) => ({
          service: c.service,
          ms: Math.round(c.cpuMs / samples),
        })),
      })
    );
  }
  baseline.push(await measureCpu(() => delay(5000)));
  save();
} finally {
  try {
    if (acquired)
      await call({
        label: "unload-bounds",
        tool: "execute_command",
        args: { command: `tickingarea remove ${lease}` },
      });
  } finally {
    await client.close();
  }
}
console.log(`Saved ${join(output, "results.json")}`);
