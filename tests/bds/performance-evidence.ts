import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { join } from "node:path";

const exec = promisify(execFile);
const compose = ["compose", "-f", "docker-compose.bds-e2e.yml", "exec", "-T"];
async function run(service: string, ...args: string[]) {
  return (
    await exec("docker", [...compose, service, ...args], {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
    })
  ).stdout;
}
const count = z.number().int().nonnegative();
const status = z.object({
  connected: z.literal(true),
  queueDepth: count,
  pendingCount: count,
  performance: z.object({
    tasks: z.record(
      z.string(),
      z.object({
        completed: count,
        failed: count,
        timedOut: count,
        cancelled: count,
        workUnits: count,
      })
    ),
  }),
});
const samples = z.object({
  calls: z
    .array(z.object({ ms: z.number().nonnegative(), label: z.string() }))
    .min(1),
  groups: z.array(z.unknown()).optional(),
});

async function memory(service: string) {
  // memory.peak is unavailable on older cgroup v2 kernels.
  const raw = await run(
    service,
    "sh",
    "-c",
    "cat /sys/fs/cgroup/memory.current && (cat /sys/fs/cgroup/memory.peak 2>/dev/null || true)"
  );
  const [current, peak] = raw.trim().split(/\s+/).map(Number);
  return {
    currentBytes: count.positive().parse(current),
    peakBytes: count.positive().optional().parse(peak),
  };
}

export async function snapshot() {
  const raw = await run(
    "bridge",
    "bun",
    "-e",
    'const r=await fetch("http://127.0.0.1:8059/api/status");if(!r.ok)throw Error(String(r.status));console.log(await r.text())'
  );
  const { performance, ...state } = status.parse(JSON.parse(raw));
  return {
    ...state,
    tasks: performance.tasks,
    bridge: await memory("bridge"),
    bedrock: await memory("minecraft-bedrock"),
  };
}

export function summarize(
  before: Awaited<ReturnType<typeof snapshot>>,
  after: Awaited<ReturnType<typeof snapshot>>,
  input: unknown
) {
  const { calls, groups } = samples.parse(input);
  const durations = calls.map((call) => call.ms).sort((a, b) => a - b);
  const percentile = (p: number) =>
    durations[Math.ceil(p * durations.length) - 1]!;
  const errors: string[] = [];
  const tasks: Record<string, Record<string, number>> = {};
  for (const name of new Set([
    ...Object.keys(before.tasks),
    ...Object.keys(after.tasks),
  ])) {
    const delta: Record<string, number> = {};
    for (const key of [
      "completed",
      "failed",
      "cancelled",
      "timedOut",
      "workUnits",
    ] as const) {
      const diff =
        (after.tasks[name]?.[key] ?? 0) - (before.tasks[name]?.[key] ?? 0);
      if (diff < 0) errors.push(name + " counter reset during fixture");
      if (key === "timedOut" && diff > 0) errors.push(name + " timed out");
      delta[key] = diff;
    }
    tasks[name] = delta;
  }
  if (!tasks["blockQueryOp.scan_region"]?.["completed"])
    errors.push("Missing compact region work");
  if (after.queueDepth || after.pendingCount)
    errors.push("Bridge still has queued or pending tasks");
  return {
    revision: process.env["GITHUB_SHA"],
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    memory: {
      before: { bridge: before.bridge, bedrock: before.bedrock },
      after: { bridge: after.bridge, bedrock: after.bedrock },
    },
    latency: {
      calls: calls.length,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      maxMs: percentile(1),
    },
    groups,
    tasks,
    errors,
  };
}

export async function savePerformance(
  dir: string,
  before: Awaited<ReturnType<typeof snapshot>>
) {
  const after = await snapshot();
  const report = summarize(
    before,
    after,
    await Bun.file(join(dir, "results.json")).json()
  );
  await Bun.write(
    join(dir, "performance.json"),
    JSON.stringify(report, null, 2) + "\n"
  );
  console.log("Performance evidence", dir, report.latency);
  if (report.errors.length) throw new Error(report.errors.join(", "));
}
