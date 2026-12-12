/** Independent-controller performance fixture. Parent runner owns Docker/BDS lifecycle.
 * Run baseline and candidate with MC_SHARED_OUTPUT pointing outside the checkout.
 * Counts/small-sample percentiles are observations, not production latency guarantees.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { McpTestClient } from "../helpers/mcp-client.js";
import { readToolEnvelope } from "../helpers/mcp-result.js";

type Data = Record<string, unknown>;
const output = process.env["MC_SHARED_OUTPUT"] ?? "/tmp/mc-shared-performance";
const samples = Number(process.env["MC_SHARED_SAMPLES"] ?? 5);
assert(Number.isInteger(samples) && samples >= 1 && samples <= 20);
const levels = (process.env["MC_SHARED_LEVELS"] ?? "1,4,8,16")
  .split(",")
  .map(Number);
assert(levels.every((n) => [1, 4, 8, 16].includes(n)));
const telemetry = process.env["MC_SHARED_TELEMETRY"] !== "0";
const exec = promisify(execFile);
const clients = Array.from(
  { length: 17 },
  () =>
    new McpTestClient(
      "http://localhost:8060",
      process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
    )
);
const bounds = {
  min: { x: 80, y: -60, z: 80 },
  max: { x: 111, y: -29, z: 111 },
};
const small = { min: bounds.min, max: { x: 95, y: -45, z: 95 } };
const checkpoint = `shared_${Date.now().toString(36)}`;
const lease = `${checkpoint}_area`;
const started = performance.now();
const calls: Array<{
  label: string;
  controller: number;
  ms: number;
  startedMs: number;
  finishedMs: number;
  retrievalMs: number;
  resourceReads: number;
  responseBytes: number;
  error?: string;
}> = [];
const groups: Data[] = [];
const measurements: Data[] = [];
const failures: string[] = [];
let acquired = false;
let saved = false;
mkdirSync(output, { recursive: true });

function object(value: unknown): Data {
  assert(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Data;
}
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
}
function persist(): void {
  writeFileSync(
    join(output, "results.json"),
    JSON.stringify(
      {
        recordedAt: new Date().toISOString(),
        host: `${process.platform}/${process.arch}`,
        bun: Bun.version,
        samples,
        levels,
        scope:
          "Independent authenticated application controllers sharing one admin principal; no active simulated players. Latency ends at tool response; exact-resource retrieval is timed separately. Cgroup CPU includes idle simulation. Status counters are cumulative and percentile windows are recent, not isolated.",
        calls,
        groups,
        measurements,
        failures,
      },
      null,
      2
    )
  );
}
async function measure(label: string): Promise<void> {
  if (!telemetry) return;
  const compose = ["compose", "-f", "docker-compose.bds-e2e.yml", "exec", "-T"];
  const cpu: Record<string, number> = {};
  for (const service of ["minecraft-bedrock", "bridge"]) {
    const { stdout } = await exec("docker", [
      ...compose,
      service,
      "cat",
      "/sys/fs/cgroup/cpu.stat",
    ]);
    const usage = Number(stdout.match(/^usage_usec (\d+)$/m)?.[1]);
    assert(Number.isFinite(usage));
    cpu[service] = usage;
  }
  const { stdout } = await exec("docker", [
    ...compose,
    "bridge",
    "bun",
    "-e",
    'const r = await fetch("http://127.0.0.1:8059/api/status"); if (!r.ok) throw new Error(String(r.status)); console.log(await r.text());',
  ]);
  const status = object(JSON.parse(stdout));
  assert.equal(status["connected"], true);
  measurements.push({
    label,
    atMs: performance.now() - started,
    cpuUsec: cpu,
    status,
  });
  persist();
}
async function call(
  controller: number,
  tool: string,
  args: Data,
  label: string
) {
  const client = clients[controller]!;
  const start = performance.now();
  const row: (typeof calls)[number] = {
    label,
    controller,
    startedMs: start - started,
    finishedMs: 0,
    ms: 0,
    retrievalMs: 0,
    resourceReads: 0,
    responseBytes: 0,
  };
  try {
    const result = await client.callTool(tool, args);
    const finish = performance.now();
    row.finishedMs = finish - started;
    row.ms = finish - start;
    row.responseBytes = Buffer.byteLength(JSON.stringify(result.raw));
    assert.equal(result.isError, false, `${label}: ${result.text}`);
    const retrievalStart = performance.now();
    const envelope = await readToolEnvelope(
      { structuredContent: result.raw.result?.["structuredContent"] },
      async (uri) => {
        row.resourceReads++;
        const resource = await client.readResource(uri);
        assert(!resource.error, JSON.stringify(resource.error));
        return resource.result;
      },
      label
    );
    row.retrievalMs = performance.now() - retrievalStart;
    assert.equal(envelope.success, true);
    return { row, data: object(envelope.data ?? {}) };
  } catch (error) {
    row.error = String(error);
    if (!row.finishedMs) {
      row.finishedMs = performance.now() - started;
      row.ms = performance.now() - start;
    }
    throw error;
  } finally {
    calls.push(row);
  }
}
async function drain<T>(pending: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(pending);
  const errors = results.flatMap((r) =>
    r.status === "rejected" ? [String(r.reason)] : []
  );
  assert.equal(errors.length, 0, errors.join("\n"));
  return results.map((r) => {
    assert.equal(r.status, "fulfilled");
    return r.value;
  });
}
const command = (command: string, label: string) =>
  call(16, "execute_command", { command }, label);
function exact(data: Data, cells: number, stripe = false): void {
  assert.deepEqual(data["coverage"], {
    requested: cells,
    observed: cells,
    unknown: 0,
    complete: true,
  });
  const result = object(data["result"]);
  const calls = Number(object(result["stats"])["scanCalls"]);
  assert(
    calls > 0 && calls <= Math.ceil(cells / 2048),
    "Loaded region exceeded its slice budget"
  );
  if (stripe) {
    assert.deepEqual(result["palette"], [
      "",
      "minecraft:stone",
      "minecraft:gold_block",
    ]);
    assert.deepEqual(result["voxels"], [
      [cells - 96, 1],
      [96, 2],
    ]);
    return;
  }
  assert.deepEqual(result["palette"], ["", "minecraft:stone"]);
  assert.deepEqual(result["voxels"], [[cells, 1]]);
}

try {
  await drain(clients.map((client) => client.connect()));
  await measure("preflight");
  await command(`tickingarea add 80 -64 80 111 -29 111 ${lease}`, "acquire");
  acquired = true;
  await delay(1000);
  await command(
    `structure save ${checkpoint} 80 -60 80 111 -29 111 false memory`,
    "checkpoint"
  );
  saved = true;
  await command("fill 80 -60 80 111 -29 111 stone", "seed");
  // Keep multi-poll work for the fairness assertion, outside the small box.
  await command("fill 80 -29 109 111 -29 111 gold_block", "mixed-stripe");
  for (const concurrency of levels) {
    // Warm every participating controller, including schema/auth/client state.
    await drain(
      Array.from({ length: concurrency }, (_, controller) =>
        call(
          controller,
          "block_query",
          { op: "read", bounds: small },
          `warmup-c${concurrency}-${controller}`
        ).then(({ data }) => exact(data, 4096))
      )
    );
    await measure(`read-c${concurrency}-before`);
    const measured: (typeof calls)[number][] = [];
    const start = performance.now();
    for (let sample = 0; sample < samples; sample++) {
      const results = await drain(
        Array.from({ length: concurrency }, (_, controller) =>
          call(
            controller,
            "block_query",
            { op: "read", bounds: small },
            `read-c${concurrency}-s${sample}-${controller}`
          )
        )
      );
      for (const result of results) {
        exact(result.data, 4096);
        measured.push(result.row);
      }
    }
    const elapsedMs = performance.now() - start;
    groups.push({
      label: `read-c${concurrency}`,
      concurrency,
      calls: measured.length,
      elapsedMs,
      callsPerSecond: (measured.length * 1000) / elapsedMs,
      p50Ms: percentile(
        measured.map((r) => r.ms),
        0.5
      ),
      p95Ms: percentile(
        measured.map((r) => r.ms),
        0.95
      ),
      maxMs: Math.max(...measured.map((r) => r.ms)),
      perController: Array.from({ length: concurrency }, (_, controller) => ({
        controller,
        calls: measured.filter((r) => r.controller === controller).length,
        meanMs:
          measured
            .filter((r) => r.controller === controller)
            .reduce((n, r) => n + r.ms, 0) / samples,
      })),
    });
    await measure(`read-c${concurrency}-after`);
    console.log(`PASS read-c${concurrency}: ${measured.length} exact reads`);

    await measure(`mixed-c${concurrency}-before`);
    const cheapRows: (typeof calls)[number][] = [];
    for (let sample = 0; sample < samples; sample++) {
      const mixed = await drain([
        ...Array.from({ length: concurrency }, (_, controller) =>
          call(
            controller,
            "block_query",
            { op: "read", bounds },
            `mixed-c${concurrency}-s${sample}-${controller}`
          ).then((result) => {
            exact(result.data, 32768, true);
            return result;
          })
        ),
        (async () => {
          await delay(50);
          const cheap = await call(
            16,
            "block_query",
            { op: "get", ...bounds.min },
            `cheap-c${concurrency}-s${sample}`
          );
          assert.equal(cheap.data["block"], "minecraft:stone");
          return cheap;
        })(),
      ]);
      const cheap = mixed[mixed.length - 1]!;
      assert(
        cheap.row.finishedMs <
          Math.max(...mixed.slice(0, -1).map((r) => r.row.finishedMs)),
        "Cheap read was starved behind every large read"
      );
      cheapRows.push(cheap.row);
      console.log(
        `PASS mixed-c${concurrency} sample ${sample + 1}/${samples}: cheap ${Math.round(cheap.row.ms)} ms`
      );
    }
    groups.push({
      label: `mixed-c${concurrency}`,
      heavyControllers: concurrency,
      cheapCalls: cheapRows.length,
      cheapP50Ms: percentile(
        cheapRows.map((r) => r.ms),
        0.5
      ),
      cheapP95Ms: percentile(
        cheapRows.map((r) => r.ms),
        0.95
      ),
      cheapMaxMs: Math.max(...cheapRows.map((r) => r.ms)),
    });
    await measure(`mixed-c${concurrency}-after`);
    console.log(
      `PASS mixed-c${concurrency}: all cheap reads progressed before heavy group finished`
    );
  }
} catch (error) {
  failures.push(String(error));
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const [needed, commands] of [
    [
      saved,
      [
        `structure load ${checkpoint} 80 -60 80`,
        `structure delete ${checkpoint}`,
      ],
    ],
    [acquired, [`tickingarea remove ${lease}`]],
  ] as const) {
    if (!needed) continue;
    for (const cmd of commands) {
      try {
        await command(cmd, "cleanup");
      } catch (error) {
        failures.push(String(error));
        process.exitCode = 1;
      }
    }
  }
  await Promise.allSettled(clients.map((client) => client.close()));
  persist();
}
console.log(`Results: ${output}; failures: ${failures.length}`);
