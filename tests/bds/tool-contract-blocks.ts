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
  console.log(
    `PASS native block modes, states, reversed bounds, drops and validation (${index} calls)`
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
