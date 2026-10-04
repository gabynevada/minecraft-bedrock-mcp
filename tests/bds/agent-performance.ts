/** Real BDS concurrency benchmark. Run sequentially against baseline and changed
 * stacks using AGENT_PERF_LABEL and AGENT_PERF_OUTPUT. Never runs other suites.
 * AGENT_PERF_SECONDS=12..20; counts default to 1,4,8,16. Requires manual agent
 * creation and a Jev-enabled bridge; quiet goals must make zero model calls. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
import type { GoalStatus } from "../../src/controller/goals.js";
const exec = promisify(execFile);
const seconds = Number(process.env["AGENT_PERF_SECONDS"] ?? 12);
const counts = (process.env["AGENT_PERF_COUNTS"] ?? "1,4,8,16")
  .split(",")
  .map(Number);
assert(seconds >= 12 && seconds <= 20);
assert(counts.every((n) => Number.isInteger(n) && n >= 1 && n <= 16));
const phaseFilter = process.env["AGENT_PERF_PHASE"] ?? "all";
assert(["all", "quiet", "blocked"].includes(phaseFilter));
const label = process.env["AGENT_PERF_LABEL"] ?? "candidate";
const output =
  process.env["AGENT_PERF_OUTPUT"] ?? `/tmp/agent-performance-${label}.json`;
const prefix = `Perf_${Date.now().toString(36)}`;
const area = `agent_perf_${Date.now().toString(36)}`;
const compose = ["compose", "-f", "docker-compose.bds-e2e.yml"];
const createClient = () =>
  new MinecraftClient({
    url: "http://localhost:8060/mcp",
    token: process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token",
  });
let client = createClient();
const created = new Set<string>();
const activeGoals = new Set<string>();
const reports: unknown[] = [];
const cleanupErrors: string[] = [];
interface PerformanceStatus {
  connected: boolean;
  performance: {
    tasks: Record<
      string,
      { completed: number; failed: number; cancelled: number; timedOut: number }
    >;
    tickIntervalsMs: {
      count: number;
      mean: number;
      p50: number;
      p95: number;
      p99: number;
      max: number;
    };
    tickIntervalsOver75Ms: number;
  };
}
const docker = (...args: string[]) =>
  exec("docker", [...compose, ...args], {
    timeout: 20000,
    maxBuffer: 2 * 1024 * 1024,
  });
async function cpu() {
  return Promise.all(
    ["minecraft-bedrock", "bridge"].map(async (service) => {
      const { stdout } = await docker(
        "exec",
        "-T",
        service,
        "cat",
        "/sys/fs/cgroup/cpu.stat"
      );
      const usec = Number(stdout.match(/^usage_usec (\d+)$/m)?.[1]);
      assert(Number.isFinite(usec), `Missing cgroup CPU counter: ${service}`);
      return { service, usec, atMs: performance.now() };
    })
  );
}
async function bridgeStatus(): Promise<PerformanceStatus> {
  const { stdout } = await docker(
    "exec",
    "-T",
    "bridge",
    "bun",
    "-e",
    'const r = await fetch("http://127.0.0.1:8059/api/status"); if (!r.ok) throw new Error(String(r.status)); console.log(await r.text());'
  );
  const status = JSON.parse(stdout) as PerformanceStatus;
  assert(status.connected, "Behavior pack disconnected");
  return status;
}
async function call<T>(
  name: string,
  args: Record<string, unknown>
): Promise<T> {
  const result = await client.sdk.callTool({ name, arguments: args });
  const body = result.structuredContent as {
    success: boolean;
    message?: string;
    data: T;
  };
  assert(body?.success && !result.isError, JSON.stringify(body));
  return body.data;
}
const command = (command: string) => call("execute_command", { command });
async function fill(commandText: string) {
  await command(commandText).catch((error: unknown) => {
    if (!String(error).includes("zero successful results")) throw error;
  });
}
const snapshot = (agent: string) =>
  call<AgentSnapshot>("agent", { action: "status", agent });
const goalStatus = (goal_id: string) =>
  call<GoalStatus>("agent_goal", { action: "status", goal_id });
async function cleanAgents() {
  for (const goal_id of activeGoals) {
    try {
      await call("agent_goal", { action: "cancel", goal_id });
      activeGoals.delete(goal_id);
    } catch (error) {
      cleanupErrors.push(`goal ${goal_id}: ${String(error)}`);
    }
  }
  for (const agent of created) {
    try {
      await call("agent", { action: "remove", agent });
      created.delete(agent);
    } catch (error) {
      cleanupErrors.push(`agent ${agent}: ${String(error)}`);
    }
  }
}
const metadata = {
  label,
  recordedAt: new Date().toISOString(),
  revision: (await exec("git", ["rev-parse", "HEAD"])).stdout.trim(),
  installedMainChecksum: (
    await docker(
      "exec",
      "-T",
      "minecraft-bedrock",
      "sha256sum",
      "/data/behavior_packs/a1b2c3d4-e5f6-7890-abcd-ef1234567890/scripts/main.js"
    )
  ).stdout.trim(),
  bun: Bun.version,
  host: `${process.platform}/${process.arch}`,
  seconds,
  counts,
  phaseFilter,
  sessionScope: "Fresh MCP client/controller after every cleaned phase",
  cpuScope:
    "Whole-container cgroup CPU including engine, scripts, HTTP and sampling overhead. CPU ms/wall ms is CPU cores used, not tick execution time.",
  telemetryScope:
    "Cumulative task-counter deltas; recent tick percentiles include up to 256 ticks, so can include pre-window setup. Derived tick mean uses cumulative totals.",
  fixture:
    "One shared stationary ward; empty survival guardians; peaceful flat terrain. Quiet escort within hold range. Blocked navigation uses 1.5-block fence enclosure, preserving head-level sight.",
};
function save() {
  writeFileSync(
    output,
    JSON.stringify(
      {
        metadata,
        reports,
        cleanupErrors,
        remainingAgents: [...created],
        remainingGoals: [...activeGoals],
      },
      null,
      2
    )
  );
}
await client.connect();
try {
  await command(`tickingarea add 32 -64 32 63 -40 63 ${area} true`);
  await Bun.sleep(1000);
  await fill("fill 32 -61 32 63 -61 63 grass_block");
  await fill("fill 32 -60 32 63 -50 63 air");
  await command("difficulty peaceful");
  await command("gamerule doDaylightCycle false");
  for (const count of counts) {
    for (const phase of ["quiet", "blocked"] as const) {
      if (phaseFilter !== "all" && phaseFilter !== phase) continue;
      const wardZ = phase === "blocked" ? 56.5 : 50.5;
      await fill("fill 38 -60 38 49 -58 47 air");
      if (phase === "blocked") {
        for (const line of [
          "38 -60 38 49 -60 38",
          "38 -60 47 49 -60 47",
          "38 -60 39 38 -60 46",
          "49 -60 39 49 -60 46",
        ])
          await fill(`fill ${line} oak_fence`);
      }
      const ward = `${prefix}_W`;
      await call("agent", {
        action: "create",
        name: ward,
        spawn: { x: 44.5, y: -60, z: wardZ },
      });
      created.add(ward);
      const guardians: string[] = [];
      const goals: string[] = [];
      for (let i = 0; i < count; i++) {
        const name = `${prefix}_G${i}`;
        const angle = (2 * Math.PI * i) / count;
        const spawn =
          phase === "quiet"
            ? {
                x: 44.5 + Math.sin(angle) * 2.5,
                y: -60,
                z: 50.5 + Math.cos(angle) * 2.5,
              }
            : {
                x: 41 + (i % 4) * 1.5,
                y: -60,
                z: 40 + Math.floor(i / 4) * 1.5,
              };
        await call("agent", { action: "create", name, spawn });
        created.add(name);
        guardians.push(name);
        await command(`gamemode survival "${name}"`);
        await call("agent", {
          action: "turn",
          agent: name,
          position: { x: 44.5, y: -58.4, z: wardZ },
          wait_ms: 1000,
          request_id: crypto.randomUUID(),
        });
        const goal = await call<GoalStatus>("agent_goal", {
          action: "start",
          agent: name,
          request_id: crypto.randomUUID(),
          decision: "jev",
          goal: {
            type: "protect",
            player: ward,
            persistent: true,
            calm_check_ms: 0,
            navigation: { recovery: "never" },
          },
          limits: {
            duration_ms: 600000,
            max_actions: 10000,
            max_model_calls: 1,
          },
        });
        activeGoals.add(goal.goal_id);
        goals.push(goal.goal_id);
      }
      await Bun.sleep(1000);
      const beforeAgents = await Promise.all(guardians.map(snapshot));
      const beforeGoals = await Promise.all(goals.map(goalStatus));
      const beforeStatus = await bridgeStatus();
      const beforeCpu = await cpu();
      const started = performance.now();
      await Bun.sleep(seconds * 1000);
      const elapsedMs = performance.now() - started;
      const afterCpu = await cpu();
      const afterStatus = await bridgeStatus();
      const afterAgents = await Promise.all(guardians.map(snapshot));
      const afterGoals = await Promise.all(goals.map(goalStatus));
      const counters = Object.fromEntries(
        Object.entries(afterStatus.performance.tasks).map(([key, after]) => {
          const before = beforeStatus.performance.tasks[key];
          return [
            key,
            Object.fromEntries(
              ["completed", "failed", "cancelled", "timedOut"].map((name) => {
                const field = name as keyof typeof after;
                return [name, after[field] - (before?.[field] ?? 0)];
              })
            ),
          ];
        })
      );
      const observations = counters["agentOp.observe"]?.["completed"] ?? 0;
      const beforeTick = beforeStatus.performance.tickIntervalsMs,
        afterTick = afterStatus.performance.tickIntervalsMs;
      const tickCount = afterTick.count - beforeTick.count;
      const report = {
        count,
        phase,
        elapsedMs,
        observations,
        observationsPerAgentSecond: observations / count / (elapsedMs / 1000),
        cpu: afterCpu.map((value, i) => ({
          service: value.service,
          cpuMs: (value.usec - beforeCpu[i]!.usec) / 1000,
          wallMs: value.atMs - beforeCpu[i]!.atMs,
          cores:
            (value.usec - beforeCpu[i]!.usec) /
            1000 /
            (value.atMs - beforeCpu[i]!.atMs),
        })),
        ticks: {
          count: tickCount,
          meanMs: tickCount
            ? (afterTick.mean * afterTick.count -
                beforeTick.mean * beforeTick.count) /
              tickCount
            : null,
          over75Ms:
            afterStatus.performance.tickIntervalsOver75Ms -
            beforeStatus.performance.tickIntervalsOver75Ms,
          recent: afterTick,
        },
        counters,
        beforeAgents,
        afterAgents,
        beforeGoals,
        afterGoals,
        raw: { beforeStatus, afterStatus, beforeCpu, afterCpu },
      };
      reports.push(report);
      save();
      console.log(
        JSON.stringify({
          count,
          phase,
          observationsPerAgentSecond: report.observationsPerAgentSecond,
          cpu: report.cpu,
          ticks: report.ticks,
          goalStates: afterGoals.map((g) => `${g.state}:${g.reason}`),
        })
      );
      assert(
        afterGoals.every((g) => g.model_calls === 0),
        "Quiet/blocked benchmark unexpectedly called Jev"
      );
      assert(
        afterGoals.every((g) => g.state === "running"),
        "A benchmark goal stopped during measurement"
      );
      if (phase === "blocked")
        assert(
          afterAgents.every(
            (g) =>
              (g.position?.z ?? Infinity) < 49 &&
              wardZ - (g.position?.z ?? wardZ) > 5
          ),
          "Fence did not retain blocked navigation outside hold range"
        );
      assert(
        afterAgents.every((g) => (g.navigation?.teleports ?? 0) === 0),
        "Benchmark guardian teleported"
      );
      await cleanAgents();
      assert.equal(
        created.size + activeGoals.size,
        0,
        "Could not clean benchmark phase"
      );
      // Baseline versions retained removed identities in the session's lease
      // renewal set. A fresh controller per phase avoids cross-phase traffic.
      await client.close();
      client = createClient();
      await client.connect();
    }
  }
} finally {
  await cleanAgents();
  await command(`tickingarea remove ${area}`).catch((error: unknown) =>
    cleanupErrors.push(String(error))
  );
  await fill("fill 38 -60 38 49 -58 47 air").catch((error: unknown) =>
    cleanupErrors.push(String(error))
  );
  save();
  await client.close();
}
