/** Real Bedrock regression for typed block edits. Run against the disposable local stack. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpTestClient } from "../helpers/mcp-client.js";

const client = new McpTestClient(
  process.env["MCP_URL"] ?? "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const output = process.env["MC_SHOTS"] ?? "/tmp/mcp-block-contracts";
mkdirSync(output, { recursive: true });
let index = 0;
function object(value: unknown): Record<string, unknown> {
  assert(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
async function call(
  name: string,
  args: Record<string, unknown>,
  error = false
) {
  const result = await client.callTool(name, args);
  writeFileSync(
    join(output, `${++index}-${name}.json`),
    JSON.stringify({ args, result }, null, 2)
  );
  assert.equal(result.isError, error, `${name}: ${result.text}`);
  return error
    ? {}
    : object(object(result.raw.result?.["structuredContent"])["data"]);
}
const command = (command: string) => call("execute_command", { command });
const set = (
  x: number,
  y: number,
  z: number,
  block_id: string,
  mode = "replace",
  states?: Record<string, unknown>
) =>
  call("blocks", {
    action: "set_block",
    x,
    y,
    z,
    block_id,
    mode,
    ...(states ? { states } : {}),
  });
const fill = (mode: string, block_id: string) =>
  call("blocks", {
    action: "fill_area",
    x: 42,
    y: -56,
    z: 42,
    x2: 40,
    y2: -58,
    z2: 40,
    block_id,
    mode,
  });
async function block(x: number, y: number, z: number) {
  return await call("block_query", { op: "get", x, y, z });
}
async function blockIs(x: number, y: number, z: number, id: string) {
  assert.equal((await block(x, y, z))["block"], `minecraft:${id}`);
}
const name = `block_contract_${Date.now()}`;
let saved = false;
await client.connect();
try {
  await command(`tickingarea add 32 -64 32 47 -40 47 ${name}`);
  await command(`structure save ${name} 40 -60 40 47 -50 47 disk`);
  saved = true;
  await call("blocks", {
    action: "fill_area",
    x: 40,
    y: -60,
    z: 40,
    x2: 47,
    y2: -50,
    z2: 47,
    block_id: "air",
  });

  await set(40, -58, 40, "gold_block");
  await set(40, -58, 40, "dirt", "keep");
  await blockIs(40, -58, 40, "gold_block");
  await set(41, -58, 40, "oak_log", "keep", { pillar_axis: "x" });
  assert.equal(
    object((await block(41, -58, 40))["states"])["pillar_axis"],
    "x"
  );
  const kept = await fill("keep", "glass");
  assert.equal(kept["volume"], 25);
  await blockIs(40, -58, 40, "gold_block");
  await blockIs(41, -58, 40, "oak_log");

  assert.equal((await fill("replace", "stone"))["volume"], 27);
  assert.equal((await fill("outline", "glass"))["volume"], 26);
  await blockIs(41, -57, 41, "stone");
  await blockIs(42, -56, 42, "glass");
  assert.equal((await fill("hollow", "gold_block"))["volume"], 27);
  await blockIs(41, -57, 41, "air");
  await blockIs(40, -58, 40, "gold_block");

  const beforeItems = await call("entities", {
    op: "count",
    entityType: "item",
    x: 45,
    y: -58,
    z: 45,
    maxDistance: 3,
  });
  await set(45, -58, 45, "gold_block");
  await set(45, -58, 45, "oak_stairs", "destroy", {
    weirdo_direction: 2,
    upside_down_bit: true,
  });
  const stairs = await block(45, -58, 45);
  assert.equal(stairs["block"], "minecraft:oak_stairs");
  const state = object(stairs["states"]);
  assert.equal(state["weirdo_direction"], 2);
  assert.equal(state["upside_down_bit"], true);
  const afterItems = await call("entities", {
    op: "count",
    entityType: "item",
    x: 45,
    y: -58,
    z: 45,
    maxDistance: 3,
  });
  assert(
    Number(afterItems["count"]) > Number(beforeItems["count"]),
    "destroy must produce native item drops"
  );
  await call("blocks", {
    action: "fill_area",
    x: 44,
    y: -58,
    z: 46,
    x2: 46,
    y2: -58,
    z2: 46,
    block_id: "gold_block",
  });
  const destroyed = await call("blocks", {
    action: "fill_area",
    x: 46,
    y: -58,
    z: 46,
    x2: 44,
    y2: -58,
    z2: 46,
    block_id: "air",
    mode: "destroy",
  });
  assert.equal(destroyed["volume"], 3);
  await blockIs(45, -58, 46, "air");

  const destroyLine = {
    action: "fill_area",
    x: 46,
    y: -58,
    z: 46,
    x2: 44,
    y2: -58,
    z2: 46,
    mode: "destroy",
  };
  assert.equal(
    (await call("blocks", { ...destroyLine, block_id: "air" }))["volume"],
    0,
    "destroying air to air is a no-op"
  );
  assert.equal(
    (
      await call("blocks", {
        ...destroyLine,
        block_id: "oak_log",
        states: { pillar_axis: "x" },
      })
    )["volume"],
    3
  );
  assert.equal(
    object((await block(45, -58, 46))["states"])["pillar_axis"],
    "x"
  );
  assert.equal(
    (
      await call("blocks", {
        ...destroyLine,
        block_id: "oak_log",
        states: { pillar_axis: "x" },
      })
    )["volume"],
    3,
    "destroying solid blocks to their own type still recreates them"
  );

  await call(
    "blocks",
    {
      action: "set_block",
      x: 40,
      y: -58,
      z: 40,
      block_id: "stone",
      mode: "outline",
    },
    true
  );
  await call(
    "blocks",
    { action: "set_block", x: 40.5, y: -58, z: 40, block_id: "stone" },
    true
  );
  await call(
    "blocks",
    {
      action: "fill_area",
      x: 32,
      y: 31,
      z: 31,
      x2: 0,
      y2: 0,
      z2: 0,
      block_id: "stone",
    },
    true
  );
  await call(
    "blocks",
    {
      action: "set_block",
      x: 40,
      y: -58,
      z: 40,
      block_id: "stone",
      states: { nonexistent_state: "bad" },
    },
    true
  );
  await blockIs(40, -58, 40, "gold_block");
  // Streaming jobs must enforce the same state contract as direct block edits.
  // Unknown keys can fail natively; registered keys for another block can be
  // silently ignored by BlockPermutation.resolve and need our exact check.
  await set(43, -58, 43, "gold_block");
  await set(44, -58, 43, "gold_block");
  await set(45, -58, 43, "gold_block");
  await call(
    "blocks",
    {
      action: "set_block",
      x: 43,
      y: -58,
      z: 43,
      block_id: "oak_stairs",
      states: { pillar_axis: "x" },
    },
    true
  );
  await call(
    "blocks",
    {
      action: "fill_area",
      x: 44,
      y: -58,
      z: 43,
      x2: 45,
      y2: -58,
      z2: 43,
      block_id: "oak_log",
      states: { upside_down_bit: true },
    },
    true
  );
  for (const x of [43, 44, 45]) await blockIs(x, -58, 43, "gold_block");
  const caps = await call("jobs", { action: "capabilities" });
  const job = {
    job_id: `${String(caps["server_time"])}_${crypto.randomUUID()}`,
    generation: caps["generation"],
  };
  await call("jobs", {
    action: "create",
    ...job,
    kind: "commands",
    on_error: "continue",
  });
  try {
    await call("jobs", {
      action: "append",
      ...job,
      sequence: 0,
      operations: [
        {
          type: "set",
          position: { x: 43, y: -58, z: 43 },
          block: "minecraft:oak_stairs",
          states: { nonexistent_state: "bad" },
        },
        {
          type: "fill",
          from: { x: 44, y: -58, z: 43 },
          to: { x: 45, y: -58, z: 43 },
          block: "minecraft:oak_log",
          states: { nonexistent_state: "bad" },
        },
        {
          type: "set",
          position: { x: 43, y: -58, z: 43 },
          block: "minecraft:oak_stairs",
          states: { pillar_axis: "x" },
        },
        {
          type: "fill",
          from: { x: 44, y: -58, z: 43 },
          to: { x: 45, y: -58, z: 43 },
          block: "minecraft:oak_log",
          states: { upside_down_bit: true },
        },
        {
          type: "set",
          position: { x: 43, y: -58, z: 44 },
          block: "minecraft:oak_stairs",
          states: { weirdo_direction: 2, upside_down_bit: true },
        },
        {
          type: "fill",
          from: { x: 44, y: -58, z: 44 },
          to: { x: 45, y: -58, z: 44 },
          block: "minecraft:oak_log",
          states: { pillar_axis: "x" },
        },
      ],
    });
    let status = await call("jobs", { action: "seal", ...job });
    const deadline = Date.now() + 15_000;
    while (
      !["completed", "failed", "cancelled"].includes(String(status["state"]))
    ) {
      assert(Date.now() < deadline, "State parity job timed out");
      await Bun.sleep(50);
      status = await call("jobs", { action: "status", ...job });
    }
    assert.equal(status["state"], "failed");
    assert.equal(status["completed"], 6);
    assert.equal(status["failed"], 4);
    assert.equal(status["succeeded"], 2);
    const receipts = await call("jobs", { action: "results", ...job });
    const results = receipts["results"] as Array<Record<string, unknown>>;
    for (const [index, key] of [
      "nonexistent_state",
      "nonexistent_state",
      "pillar_axis",
      "upside_down_bit",
    ].entries()) {
      assert.equal(results[index]?.["success"], false);
      const message = String(results[index]?.["message"]);
      assert.match(message, /Invalid state|Failed to resolve block/);
      assert(
        message.includes(key),
        `State failure must identify ${key}: ${message}`
      );
    }
    for (const x of [43, 44, 45]) await blockIs(x, -58, 43, "gold_block");
    const stairs = object((await block(43, -58, 44))["states"]);
    assert.equal(stairs["weirdo_direction"], 2);
    assert.equal(stairs["upside_down_bit"], true);
    for (const x of [44, 45])
      assert.equal(
        object((await block(x, -58, 44))["states"])["pillar_axis"],
        "x"
      );
  } finally {
    await call("jobs", { action: "cancel", ...job });
  }
  const groups: string[] = [];
  const groupCleanupErrors: unknown[] = [];
  try {
    const spawnArgs = {
      op: "spawn",
      entityType: "minecraft:armor_stand",
      count: 2,
      x: 46,
      y: -55,
      z: 42,
      radius: 0,
      owned: true,
    };
    const wave = await call("entities", spawnArgs);
    const waveId = String(wave["group_id"]);
    groups.push(waveId);
    const unrelated = await call("entities", { ...spawnArgs, count: 1 });
    const unrelatedId = String(unrelated["group_id"]);
    groups.push(unrelatedId);
    assert.equal((wave["entity_ids"] as string[]).length, 2);
    assert.equal((unrelated["entity_ids"] as string[]).length, 1);
    // Even copying an owned tag onto a neighboring entity cannot grant ownership.
    await command(
      `tag @e[type=armor_stand,x=46,y=-55,z=42,r=5] add mcp_group_${waveId}`
    );
    const removed = await call("entities", {
      op: "group_remove",
      group_id: waveId,
    });
    assert.equal(removed["removed"], 2);
    assert.equal(removed["complete"], true);
    assert.equal(
      (await call("entities", { op: "group_query", group_id: unrelatedId }))[
        "count"
      ],
      1
    );
    assert.equal(
      (await call("entities", { op: "group_remove", group_id: waveId }))[
        "removed"
      ],
      0
    );
    assert.equal(
      (await call("entities", { op: "group_remove", group_id: unrelatedId }))[
        "removed"
      ],
      1
    );
    const deathWave = await call("entities", {
      ...spawnArgs,
      entityType: "minecraft:cow",
      count: 1,
    });
    const deathGroupId = String(deathWave["group_id"]);
    groups.push(deathGroupId);
    assert.equal((deathWave["entity_ids"] as string[]).length, 1);
    // Native spawn defaults can distance-despawn animals between calls. Owned
    // groups must remain alive/cleanup-addressable until death or explicit removal.
    await Bun.sleep(1500);
    const liveDeathGroup = await call("entities", {
      op: "group_query",
      group_id: deathGroupId,
    });
    assert.equal(
      liveDeathGroup["count"],
      1,
      "Owned cow despawned before the death test"
    );
    assert.deepEqual(liveDeathGroup["unavailable_ids"], []);
    // This fresh, server-generated tag belongs only to the cow just spawned.
    // /kill exercises the native death event; group_remove uses Entity.remove.
    await command(`kill @e[type=cow,tag=mcp_group_${deathGroupId}]`);
    const deathDeadline = Date.now() + 5000;
    let deadGroup = await call("entities", {
      op: "group_query",
      group_id: deathGroupId,
    });
    while ((deadGroup["entity_ids"] as string[]).length > 0) {
      assert(
        Date.now() < deathDeadline,
        "Native death event did not release the owned entity ID"
      );
      await Bun.sleep(50);
      deadGroup = await call("entities", {
        op: "group_query",
        group_id: deathGroupId,
      });
    }
    assert.equal(deadGroup["count"], 0);
    assert.deepEqual(deadGroup["unavailable_ids"], []);
    const deadCleanup = await call("entities", {
      op: "group_remove",
      group_id: deathGroupId,
    });
    assert.equal(deadCleanup["complete"], true);
    assert.equal(deadCleanup["removed"], 0);
  } finally {
    for (const group_id of groups) {
      try {
        await call("entities", { op: "group_remove", group_id });
      } catch (error) {
        groupCleanupErrors.push(error);
        console.error(`Owned group cleanup failed: ${String(error)}`);
      }
    }
  }
  // An original test failure propagates past here after cleanup; only report
  // cleanup as the primary failure when the checks themselves succeeded.
  if (groupCleanupErrors.length)
    throw new Error(
      `Owned group cleanup failed: ${groupCleanupErrors.map(String).join("; ")}`
    );
  console.log(
    `PASS native block modes, states, job parity, owned entity cleanup, reversed bounds, drops and validation (${index} calls)`
  );
} finally {
  try {
    if (saved) {
      await command(`structure load ${name} 40 -60 40`);
      await command(`structure delete ${name}`);
    }
    await command(`tickingarea remove ${name}`);
  } finally {
    await client.close();
  }
}
