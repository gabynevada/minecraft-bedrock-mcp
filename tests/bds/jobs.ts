/** Large-workload, recovery and permission tests against the disposable BDS stack. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MinecraftClient } from "../../src/client/minecraft-client.js";
import type { JobOperation, MinecraftJob } from "../../src/client/jobs.js";
const base = process.env["MCP_URL"] ?? "http://localhost:8060";
const admin = new MinecraftClient({
  url: new URL("/mcp", base).href,
  token: process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token",
});
const restricted = new MinecraftClient({
  url: new URL("/mcp/agent", base).href,
  token: "access-team-token",
});
const other = new MinecraftClient({
  url: new URL("/mcp/agent", base).href,
  token: "access-other-token",
});
const reports: unknown[] = [];
const output = process.env["MCP_TEST_OUTPUT"] ?? "/tmp";
mkdirSync(output, { recursive: true });
const createdCharacters = new Set<string>();
const characterJobs: MinecraftJob[] = [];
async function call(
  client: MinecraftClient,
  name: string,
  args: Record<string, unknown>
) {
  const r = await client.sdk.callTool({ name, arguments: args });
  assert(!r.isError, JSON.stringify(r));
  return r.structuredContent as { data: Record<string, unknown> };
}
const cmd = (command: string) => call(admin, "execute_command", { command });
function* commands(count: number): Generator<JobOperation> {
  for (let i = 0; i < count; i++)
    yield {
      type: "command",
      command: "scoreboard players add counter jobbench 1",
    };
}
function pass(name: string, data: unknown = {}) {
  console.log(`PASS ${name} ${JSON.stringify(data)}`);
  reports.push({ name, data });
  writeFileSync(
    join(output, "jobs-live-results.json"),
    JSON.stringify(reports, null, 2)
  );
}
try {
  await admin.connect();
  await restricted.connect();
  await other.connect();
  await admin.sdk.callTool({
    name: "execute_command",
    arguments: { command: "scoreboard objectives remove jobbench" },
  });
  await cmd("scoreboard objectives add jobbench dummy");
  await admin.sdk.callTool({
    name: "execute_command",
    arguments: { command: "tickingarea remove jobs_spawn" },
  });
  await cmd("tickingarea add 16 -64 16 31 -50 31 jobs_spawn");
  await Bun.sleep(1000);

  const serialStart = performance.now();
  for (let i = 0; i < 20; i++)
    await cmd("scoreboard players add baseline jobbench 1");
  pass("serial baseline (20 commands)", {
    ms: performance.now() - serialStart,
  });
  await cmd("scoreboard players set counter jobbench 0");
  await call(admin, "batch", {
    commands: Array.from(
      { length: 1000 },
      () => "scoreboard players add counter jobbench 1"
    ),
  });
  await cmd("scoreboard players test counter jobbench 1000 1000");
  pass("existing batch uses native execution");
  const counts =
    process.env["JOB_TEST_COUNTS"] === undefined
      ? [1000, 10000, 50000]
      : process.env["JOB_TEST_COUNTS"]!.split(",").filter(Boolean).map(Number);
  for (const count of counts) {
    await cmd("scoreboard players set counter jobbench 0");
    const job = await admin.jobs.create({ kind: "commands" });
    console.log(`JOB ${count} ${JSON.stringify(job.key)}`);
    const started = performance.now();
    const latency: number[] = [];
    let probing = true;
    const probe = (async () => {
      while (probing) {
        const t = performance.now();
        try {
          await cmd("time query daytime");
          latency.push(performance.now() - t);
        } catch {
          /* probe may disconnect during the intentional bridge restart */
        }
        await Bun.sleep(500);
      }
    })();
    const write = job.write(commands(count), {
      batchSize: 1024,
      maxBufferedBatches: 4,
    });
    if (count === 50000) {
      await Bun.sleep(2000);
      const r = spawnSync(
        "docker",
        ["compose", "-f", "docker-compose.bds-e2e.yml", "restart", "bridge"],
        { encoding: "utf8" }
      );
      assert.equal(r.status, 0, r.stderr);
    }
    await write;
    await job.seal();
    let statusReads = 0;
    const result = await job.wait({ onProgress: () => statusReads++ });
    probing = false;
    await probe;
    assert.equal(result.state, "completed", JSON.stringify(result));
    assert.equal(result.completion_events, true);
    assert.equal(result.succeeded, count);
    await cmd(`scoreboard players test counter jobbench ${count} ${count}`);
    latency.sort((a, b) => a - b);
    const ms = performance.now() - started;
    pass(
      `${count} non-idempotent commands${count === 50000 ? " across bridge restart" : ""}`,
      {
        ms,
        opsPerSecond: (count * 1000) / ms,
        statusReads,
        p95ProbeMs: latency[Math.floor(latency.length * 0.95)],
        result,
      }
    );
  }
  await cmd("scoreboard players set counter jobbench 0");
  const retry = await admin.jobs.create({ kind: "commands" });
  const operations = [...commands(32)];
  const append = {
    action: "append" as const,
    ...retry.key,
    sequence: 0,
    operations,
  };
  await admin.jobs.call(append);
  await admin.jobs.call(append);
  await retry.seal();
  assert.equal((await retry.wait()).completed, 32);
  await cmd("scoreboard players test counter jobbench 32 32");
  pass("duplicate append executes exactly once");
  const failing = await admin.jobs.create({ kind: "commands" });
  await failing.append([
    { type: "command", command: "this_is_invalid" },
    ...commands(1),
  ]);
  await failing.seal();
  const failed = await failing.wait();
  assert.equal(failed.state, "failed");
  assert.equal(failed.completed, 1);
  assert.equal(failed.skipped, 1);
  pass("stop-on-error skips dependent operations");
  const cancelled = await admin.jobs.create({ kind: "commands" });
  await cancelled.append([...commands(1024)]);
  await cancelled.cancel();
  const stopped = await cancelled.status();
  await Bun.sleep(300);
  assert.equal((await cancelled.status()).completed, stopped.completed);
  pass("cancel stops remaining command work", stopped);
  const remote = await admin.jobs.create({ kind: "commands" });
  await remote.append([
    {
      type: "set",
      position: { x: 600, y: -60, z: 600 },
      block: "minecraft:gold_block",
    },
    {
      type: "fill",
      from: { x: 640, y: -60, z: 640 },
      to: { x: 643, y: -60, z: 643 },
      block: "minecraft:stone",
    },
  ]);
  await remote.seal();
  const remoteState = await remote.wait();
  assert.equal(remoteState.state, "completed", JSON.stringify(remoteState));
  // Readback commands also acquire their own loaded regions through typed verification below.
  await cmd("tickingarea add 600 -64 600 643 -50 643 jobs_verify");
  await Bun.sleep(1000);
  await cmd("testforblock 600 -60 600 gold_block");
  await cmd("testforblock 643 -60 643 stone");
  await cmd("setblock 600 -60 600 air");
  await cmd("fill 640 -60 640 643 -60 643 air");
  await cmd("tickingarea remove jobs_verify");
  pass("typed block edits load remote regions and pass readback");
  await assert.rejects(
    () => restricted.jobs.create({ kind: "commands" }),
    /Input validation error/
  );
  await call(restricted, "agent", { action: "create", name: "StreamWalker" });
  createdCharacters.add("StreamWalker");
  const gameplay = await restricted.jobs.create({
    kind: "agent",
    agent: "StreamWalker",
  });
  characterJobs.push(gameplay);
  await assert.rejects(() => other.jobs.resume(gameplay.key), /JOB_NOT_FOUND/);
  await cmd("scoreboard players set forbidden jobbench 0");
  const beforeForbidden = await gameplay.status();
  await assert.rejects(
    () =>
      gameplay.append([
        {
          type: "command",
          command: "scoreboard players add forbidden jobbench 1",
        },
      ]),
    /Input validation error/
  );
  const afterForbidden = await gameplay.results();
  for (const field of [
    "accepted",
    "completed",
    "buffered",
    "next_sequence",
  ] as const)
    assert.equal(
      afterForbidden[field],
      beforeForbidden[field],
      `Rejected append changed ${field}`
    );
  assert.equal(afterForbidden.accepted, 0);
  assert.deepEqual(afterForbidden.results, []);
  await cmd("scoreboard players test forbidden jobbench 0 0");
  pass(
    "gameplay command append is rejected by the input contract without accepting or executing work"
  );
  await assert.rejects(
    () => restricted.jobs.create({ kind: "agent", agent: "StreamWalker" }),
    /CONTROL_IN_USE/
  );
  await call(restricted, "agent", { action: "create", name: "StreamPeer" });
  createdCharacters.add("StreamPeer");
  const peer = await restricted.jobs.create({
    kind: "agent",
    agent: "StreamPeer",
  });
  characterJobs.push(peer);
  await peer.append([
    { type: "agent", input: { action: "move", forward: 0, duration_ms: 5000 } },
    { type: "agent", input: { action: "turn", yaw: 30 } },
  ]);
  await Bun.sleep(500);
  const peerCancelled = await peer.cancel();
  assert.equal(peerCancelled.failed, 1);
  assert.equal(peerCancelled.skipped, 1);
  assert.equal((await peer.status()).state, "cancelled");
  await call(restricted, "agent", { action: "join", agent: "StreamPeer" });
  await call(restricted, "agent", { action: "release" });
  await call(admin, "agent", { action: "remove", agent: "StreamPeer" });
  createdCharacters.delete("StreamPeer");
  pass(
    "independent character jobs, exclusive ownership and gameplay cancellation"
  );
  const actionCount = Number(process.env["JOB_TEST_STEPS"] ?? 4200);
  const start = performance.now();
  function* movement(): Generator<JobOperation> {
    for (let i = 0; i < actionCount; i++)
      yield {
        type: "agent",
        input: { action: "move", forward: 0, duration_ms: 50 },
      };
  }
  console.log(`Running ${actionCount} physical steps…`);
  await Promise.all([
    gameplay.write(movement(), { batchSize: 64, maxBufferedBatches: 4 }),
    (async () => {
      await Bun.sleep(250);
      await call(restricted, "agent", {
        action: "status",
        agent: "StreamWalker",
      });
      await call(restricted, "observe", {
        agent: "StreamWalker",
        image: false,
        quality: "low",
      });
      pass("status and vision remain available during streaming");
    })(),
  ]);
  await gameplay.seal();
  const state = await gameplay.wait();
  assert.equal(state.state, "completed", JSON.stringify(state));
  assert.equal(state.completed, actionCount);
  await call(restricted, "agent", { action: "join", agent: "StreamWalker" });
  await call(restricted, "agent", {
    action: "turn",
    agent: "StreamWalker",
    yaw: 0,
    wait_ms: 1000,
  });
  pass(`${actionCount} physical steps and subsequent ordinary action`, {
    ms: performance.now() - start,
    state,
  });
  await call(restricted, "agent", { action: "release" });
  await call(admin, "agent", { action: "remove", agent: "StreamWalker" });
  createdCharacters.delete("StreamWalker");
  const wrong = await admin.jobs.create({ kind: "commands" });
  await wrong.cancel();
  await assert.rejects(
    () => admin.jobs.resume({ ...wrong.key, generation: "wrong-world" }),
    /WORLD_RESTARTED/
  );
  pass("world-generation mismatch refuses replay");
  await cmd("scoreboard objectives remove jobbench");
  await cmd("tickingarea remove jobs_spawn");
  const restart = spawnSync(
    "docker",
    [
      "compose",
      "-f",
      "docker-compose.bds-e2e.yml",
      "restart",
      "minecraft-bedrock",
    ],
    { encoding: "utf8" }
  );
  assert.equal(restart.status, 0, restart.stderr);
  await Bun.sleep(15000);
  await assert.rejects(() => admin.jobs.resume(wrong.key), /WORLD_RESTARTED/);
  pass("actual world restart reports unknown outcome and refuses replay");
} finally {
  // On assertion failure, release job ownership before removing the characters.
  // Only touch characters created by this run; never mask the original failure.
  if (createdCharacters.size) {
    await Promise.allSettled(characterJobs.map((job) => job.cancel()));
    await restricted.sdk
      .callTool({
        name: "agent",
        arguments: { action: "release" },
      })
      .catch(() => undefined);
    for (const agent of createdCharacters) {
      try {
        await call(admin, "agent", { action: "remove", agent });
      } catch (error) {
        console.error(`Cleanup could not remove ${agent}:`, error);
      }
    }
  }
  await admin.close();
  await restricted.close();
  await other.close();
}
