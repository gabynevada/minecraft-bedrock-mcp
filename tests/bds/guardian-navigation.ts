/** Real moving-ward benchmark. Run with tests/bds/navigation.compose.yml.
 * NAV_BASELINE=1 records failures without asserting release gates.
 * NAV_SECONDS=60 NAV_ROUNDS=10 selects the full walking acceptance run. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import type { AgentSnapshot, Point } from "../../src/agent/protocol.js";
import type { GoalStatus } from "../../src/controller/goals.js";
const admin = new MinecraftClient({
  url: "http://localhost:8060/mcp",
  token: "e2e-token",
});
const seconds = Number(process.env["NAV_SECONDS"] ?? 20);
const rounds = Number(process.env["NAV_ROUNDS"] ?? 1);
const course = process.env["NAV_COURSE"] ?? "walk";
const baseline = process.env["NAV_BASELINE"] === "1";
const output = process.env["NAV_OUTPUT"] ?? "/tmp/guardian-navigation.json";
const prefix = `Nav_${Date.now().toString(36)}`;
const reports: Record<string, unknown>[] = [];
const created: string[] = [];
const goals: string[] = [];
assert(
  seconds >= 12 && seconds <= 60,
  "NAV_SECONDS must be 12..60 for this course"
);
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 10);
const scripts = readdirSync("behavior-pack/scripts")
  .filter((f) => f.endsWith(".js"))
  .sort();
const checksums = Object.fromEntries(
  scripts.map((f) => [
    f,
    createHash("sha256")
      .update(readFileSync(`behavior-pack/scripts/${f}`))
      .digest("hex"),
  ])
);
const docker = (...args: string[]) =>
  execFileSync(
    "docker",
    ["compose", "-f", "docker-compose.bds-e2e.yml", ...args],
    { encoding: "utf8" }
  );
const installed = docker(
  "exec",
  "-T",
  "minecraft-bedrock",
  "sha256sum",
  ...scripts.map(
    (f) =>
      `/data/behavior_packs/a1b2c3d4-e5f6-7890-abcd-ef1234567890/scripts/${f}`
  )
);
for (const line of installed.trim().split("\n")) {
  const [hash, path] = line.trim().split(/\s+/);
  assert.equal(
    hash,
    checksums[path!.split("/").pop()!],
    "Installed pack differs from local output"
  );
}
const versions = [
  ...docker("logs", "--tail", "1000", "minecraft-bedrock").matchAll(
    /Version: ([\d.]+)/g
  ),
];
const metadata = {
  started_at: new Date().toISOString(),
  revision: execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  dirty:
    execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim()
      .length > 0,
  bedrock_version: versions[versions.length - 1]?.[1],
  pack_checksums: checksums,
  equipment: "empty inventory, survival, full health, peaceful difficulty",
};
const distance = (a: Point, b: Point) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
async function call<T>(
  name: string,
  args: Record<string, unknown>
): Promise<T> {
  const r = await admin.sdk.callTool({ name, arguments: args });
  const body = r.structuredContent as {
    success: boolean;
    message?: string;
    data: T;
  };
  assert(body?.success && !r.isError, JSON.stringify(body));
  return body.data;
}
const cmd = (command: string) => call("execute_command", { command });
const step = (agent: string, args: Record<string, unknown>) =>
  call<AgentSnapshot>("agent", {
    agent,
    request_id: crypto.randomUUID(),
    wait_ms: 1000,
    ...args,
  });
const status = (agent: string) =>
  call<AgentSnapshot>("agent", { agent, action: "status" });
const goalStatus = (goal_id: string) =>
  call<GoalStatus>("agent_goal", { action: "status", goal_id });
function save() {
  writeFileSync(
    output,
    JSON.stringify(
      {
        ...metadata,
        baseline,
        seconds,
        rounds,
        reports,
      },
      null,
      2
    )
  );
}
await admin.connect();
try {
  await cmd("tickingarea remove guardian_nav").catch(() => {});
  await cmd("tickingarea add 16 -64 16 320 -40 48 guardian_nav true");
  for (let i = 0; ; i++) {
    const scan = await call<{ result: { stats: { unknown: number } } }>(
      "block_query",
      {
        op: "read",
        bounds: {
          min: { x: 40, y: -61, z: 24 },
          max: { x: 40, y: -60, z: 24 },
        },
      }
    );
    if (scan.result.stats.unknown === 0) break;
    assert(i < 40, "Test terrain did not load");
    await Bun.sleep(250);
  }
  await cmd("fill 16 -61 16 320 -61 48 grass_block").catch((e: unknown) => {
    if (!String(e).includes("zero successful results")) throw e;
  });
  for (let y = -60; y <= -49; y += 3)
    await cmd(`fill 16 ${y} 16 320 ${y + 2} 48 air`).catch((e: unknown) => {
      if (!String(e).includes("zero successful results")) throw e;
    });
  if (course === "wall") await cmd("fill 44 -60 16 44 -57 28 stone");
  if (course === "stairs") {
    for (let x = 40; x < 46; x++) {
      const y = -60 + x - 40;
      if (y > -60) await cmd(`fill ${x} -60 21 ${x} ${y - 1} 27 stone`);
      await cmd(
        `fill ${x} ${y} 21 ${x} ${y} 27 stone_stairs ["weirdo_direction"=0,"upside_down_bit"=false]`
      );
    }
    await cmd("fill 46 -60 21 160 -55 27 stone");
  }
  await cmd("difficulty peaceful");
  await cmd("gamerule doDaylightCycle false");
  for (let round = 0; round < rounds; round++) {
    const wardName = `${prefix}_W${round}`,
      guardName = `${prefix}_G${round}`;
    for (const [name, x] of [
      [wardName, 30.5],
      [guardName, 26.5],
    ] as const) {
      await call<AgentSnapshot>("agent", {
        action: "create",
        name,
        spawn: { x, y: -60, z: 24.5 },
      });
      created.push(name);
      await cmd(`gamemode survival "${name}"`);
    }
    await step(wardName, { action: "turn", yaw: -90, pitch: 0 });
    await step(guardName, { action: "turn", yaw: -90, pitch: 0 });
    const goal = await call<GoalStatus>("agent_goal", {
      action: "start",
      agent: guardName,
      request_id: crypto.randomUUID(),
      decision: "jev",
      goal: {
        type: "protect",
        player: wardName,
        persistent: true,
        ...(baseline
          ? { calm_check_ms: 0 }
          : {
              navigation: {
                recovery: process.env["NAV_RECOVERY"] ?? "walk_then_teleport",
              },
            }),
      },
      limits: {
        duration_ms: (seconds * 3 + 30) * 1000,
        max_actions: 1000,
        max_model_calls: 10,
      },
    });
    goals.push(goal.goal_id);
    await Bun.sleep(1000);
    if (["separation", "blocked", "unsafe"].includes(course)) {
      if (course === "separation" || course === "unsafe") {
        if (course === "unsafe") {
          await cmd("fill 104 -61 18 117 -61 31 magma");
          await cmd("setblock 110 -61 24 grass_block");
        }
        await cmd(`tp "${wardName}" 110.5 -60 24.5`);
      } else {
        const at = (await status(guardName)).position!;
        const x = Math.floor(at.x),
          z = Math.floor(at.z);
        for (const command of [
          `fill ${x - 2} -60 ${z - 2} ${x + 2} -57 ${z - 2} stone`,
          `fill ${x - 2} -60 ${z + 2} ${x + 2} -57 ${z + 2} stone`,
          `fill ${x - 2} -60 ${z - 1} ${x - 2} -57 ${z + 1} stone`,
          `fill ${x + 2} -60 ${z - 1} ${x + 2} -57 ${z + 1} stone`,
        ])
          await cmd(command);
      }
      const samples: AgentSnapshot[] = [];
      const never = process.env["NAV_RECOVERY"] === "never";
      let landingRefused = false;
      const until = performance.now() + (never ? 14000 : 30000);
      while (performance.now() < until) {
        const g = await status(guardName);
        samples.push(g);
        if (
          course === "unsafe" &&
          g.navigation?.reason === "REJOIN_NO_SAFE_SPOT" &&
          !landingRefused
        ) {
          assert.equal(g.navigation.teleports, 0);
          landingRefused = true;
          await cmd("fill 104 -61 18 117 -61 31 grass_block");
        }
        if ((g.navigation?.teleports ?? 0) > 0) break;
        await Bun.sleep(200);
      }
      const last = samples[samples.length - 1]!;
      reports.push({
        round,
        course,
        never,
        landing_refused: landingRefused,
        samples,
      });
      save();
      console.log(
        JSON.stringify({ course, never, navigation: last.navigation })
      );
      assert.equal(last.navigation?.teleports ?? 0, never ? 0 : 1);
      if (!never) {
        if (course === "unsafe")
          assert(landingRefused, "Recovery ignored the hazardous landing area");
        assert.equal(
          last.navigation?.last_teleport?.reason,
          course === "blocked" ? "NAVIGATION_FAILED" : "EXTREME_SEPARATION"
        );
        if (course === "blocked") {
          assert(last.navigation!.last_teleport!.stalled_ticks >= 120);
          assert(last.navigation!.last_teleport!.recovery_attempts >= 2);
        }
        // Another extreme separation inside the cooldown cannot teleport again.
        await cmd(`tp "${wardName}" 200.5 -60 24.5`);
        const cooldownUntil = performance.now() + 8000;
        while (performance.now() < cooldownUntil) {
          const g = await status(guardName);
          samples.push(g);
          assert.equal(
            g.navigation?.teleports,
            1,
            "Recovery bypassed its cooldown"
          );
          await Bun.sleep(200);
        }
      } else {
        assert(
          (last.navigation?.expires_tick ?? 0) -
            (samples[0]!.navigation?.expires_tick ?? 0) >=
            100,
          "The never trial did not observe enough native ticks"
        );
      }
      assert(samples.every((g) => g.lifecycle === "alive" && g.health === 20));
      save();
      assert.equal((await goalStatus(goal.goal_id)).model_calls, 0);
      await call("agent_goal", { action: "cancel", goal_id: goal.goal_id });
      for (const agent of [wardName, guardName])
        await call("agent", { action: "remove", agent });
      continue;
    }
    const startWard = (await status(wardName)).position!;
    // Queued constant-direction movement has no navigation dependency and no
    // bridge waits between its steps. Each batch is at most 64 * 5 seconds.
    const movement: Record<string, unknown>[] = [];
    const walk = (ms: number) => {
      while (ms > 0) {
        const duration_ms = Math.min(5000, ms);
        movement.push({ action: "move", forward: 1, speed: 1, duration_ms });
        ms -= duration_ms;
      }
    };
    const turn = (yaw: number) =>
      movement.push({ action: "turn", yaw, pitch: 0 });
    if (course === "wall") {
      walk(2000);
      turn(0);
      walk(2000);
      turn(-90);
      walk(5000);
      turn(180);
      walk(2000);
      turn(-90);
      walk(Math.max(0, seconds * 1000 - 11000));
    } else walk(seconds * 1000);
    await step(wardName, { action: "batch", wait_ms: 0, steps: movement });
    const samples: {
      at_ms: number;
      guardian: AgentSnapshot;
      ward: AgentSnapshot;
      separation: number;
    }[] = [];
    const started = performance.now();
    while (performance.now() - started < (seconds * 3 + 20) * 1000) {
      const [guardian, ward] = await Promise.all([
        status(guardName),
        status(wardName),
      ]);
      assert(guardian.position && ward.position);
      samples.push({
        at_ms: performance.now() - started,
        guardian,
        ward,
        separation: distance(guardian.position, ward.position),
      });
      if (ward.action?.state === "completed") break;
      assert(ward.action?.state !== "failed", JSON.stringify(ward.action));
      await Bun.sleep(200);
    }
    assert.equal(
      samples[samples.length - 1]!.ward.action?.state,
      "completed",
      "Ward driver timed out"
    );
    await step(wardName, { action: "stop" });
    await call("agent_goal", { action: "cancel", goal_id: goal.goal_id });
    const end = await goalStatus(goal.goal_id);
    const measured = samples.filter((s) => s.at_ms >= 2000);
    const separations = measured.map((s) => s.separation).sort((a, b) => a - b);
    const withinSix =
      measured.filter((s) => s.separation <= 6).length / measured.length;
    const wardTravel = samples.reduce(
      (length, s, i) =>
        length +
        distance(
          i ? samples[i - 1]!.ward.position! : startWard,
          s.ward.position!
        ),
      0
    );
    // Position discontinuities supplement native teleport counters on old builds.
    const jumps = samples
      .slice(1)
      .filter(
        (s, i) =>
          distance(s.guardian.position!, samples[i]!.guardian.position!) >
          (15 * (s.at_ms - samples[i]!.at_ms)) / 1000 + 1
      ).length;
    const data = {
      round,
      course,
      within_six: withinSix,
      p50: separations[Math.floor(separations.length * 0.5)],
      p95: separations[Math.floor(separations.length * 0.95)],
      ward_travel: wardTravel,
      elapsed_ms: performance.now() - started,
      planned_walk_ticks: seconds * 20,
      discontinuities: jumps,
      max_stalled_ticks_outside_range: Math.max(
        0,
        ...measured
          .filter((s) => s.separation > 6)
          .map((s) => s.guardian.navigation?.stalled_ticks ?? 0)
      ),
      replans_per_game_minute:
        ((samples[samples.length - 1]!.guardian.navigation?.replans ?? 0) *
          60) /
        seconds,
      failed_plans:
        samples[samples.length - 1]!.guardian.navigation?.failed_plans ?? 0,
      goal: end,
      samples,
    };
    reports.push(data);
    save();
    console.log(
      JSON.stringify({ ...data, goal: end.state, samples: samples.length })
    );
    assert(wardTravel > seconds * 2.5, "Ward driver did not sustain walking");
    assert.equal(end.model_calls, 0, "Calm navigation must not call Jev");
    if (!baseline) {
      if (course === "walk")
        assert(withinSix >= 0.95, "Guardian fell behind a walking ward");
      else
        assert(
          samples[samples.length - 1]!.separation < 6,
          "Guardian did not complete the obstacle course"
        );
      assert.equal(jumps, 0, "Guardian teleported during ordinary walking");
      assert.equal(
        samples[samples.length - 1]!.guardian.navigation?.teleports ?? 0,
        0
      );
      assert(
        samples.every(
          (s) =>
            s.guardian.lifecycle === "alive" && (s.guardian.health ?? 20) === 20
        ),
        "Navigation caused damage"
      );
    }
    for (const agent of [wardName, guardName])
      await call("agent", { action: "remove", agent });
  }
} finally {
  for (const goal_id of goals)
    await call("agent_goal", { action: "cancel", goal_id }).catch(() => {});
  for (const agent of created)
    await call("agent", { action: "remove", agent }).catch(() => {});
  await cmd("tickingarea remove guardian_nav").catch(() => {});
  save();
  await admin.close();
}
