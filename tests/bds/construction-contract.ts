/** Real Bedrock construction regressions; run against the disposable local stack. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpTestClient } from "../helpers/mcp-client.js";

const client = new McpTestClient(
  process.env["MCP_URL"] ?? "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const output = process.env["MC_SHOTS"] ?? "/tmp/mcp-construction-contract";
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
  if (error) return {};
  const data = object(result.raw.result?.["structuredContent"])["data"];
  return data === undefined ? {} : object(data);
}
const command = (command: string) => call("execute_command", { command });
const block = (x: number) =>
  call("block_query", { op: "get", x, y: -58, z: 40 });
const region = (x: number, block: string) => ({ x, y: -58, z: 40, block });
const name = `construction_contract_${Date.now()}`;
let saved = false;
await client.connect();
try {
  await command(`tickingarea add 32 -64 32 47 -40 47 ${name}`);
  await command(`structure save ${name} 40 -60 40 47 -56 42 disk`);
  saved = true;
  await call("blocks", {
    action: "fill_area",
    x: 40,
    y: -60,
    z: 40,
    x2: 47,
    y2: -56,
    z2: 42,
    block_id: "air",
  });

  const placed = await call("schematic", {
    regions: [
      { ...region(42, "stone"), x2: 40 },
      { ...region(40, "dirt"), x2: 41 },
      region(40, "stone"),
    ],
  });
  assert.equal(placed["requestedTotal"], 3);
  for (const [x, id] of [
    [40, "stone"],
    [41, "dirt"],
    [42, "stone"],
  ] as const)
    assert.equal((await block(x))["block"], `minecraft:${id}`);

  const invalid = [
    { palette: ["stone"], size: [2, 1, 1], voxels: [[1, 0]] },
    {
      regions: [
        {
          x: 0,
          y: -64,
          z: 0,
          x2: 1000000,
          y2: 319,
          z2: 1000000,
          block: "stone",
        },
      ],
    },
  ];
  for (const input of invalid) {
    await call(
      "sequence",
      {
        steps: [
          {
            tool: "schematic",
            arguments: { regions: [region(40, "diamond_block")] },
          },
          { tool: "schematic", arguments: input },
        ],
      },
      true
    );
    assert.equal((await block(40))["block"], "minecraft:stone");
  }

  await call("schematic", {
    regions: [{ ...region(40, "oak_log"), states: { pillar_axis: "x" } }],
  });
  const captured = await call("schematic", {
    action: "capture",
    bounds: {
      min: { x: 40, y: -58, z: 40 },
      max: { x: 42, y: -58, z: 40 },
    },
  });
  // Deliberately truncate the advisory regions: the complete RLE must win.
  await call("schematic", {
    ...object(captured["result"]),
    origin: { x: 44, y: -58, z: 40 },
    regions: [],
    regionsTruncated: true,
  });
  for (let x = 40; x <= 42; x++) {
    const source = await block(x),
      copy = await block(x + 4);
    assert.equal(copy["block"], source["block"]);
    assert.deepEqual(copy["states"], source["states"]);
  }
  const plan = await call("schematic", {
    action: "plan",
    regions: [region(40, "diamond_block")],
  });
  assert.equal(plan["uniqueCells"], 1);
  assert.equal(
    (await block(40))["block"],
    "minecraft:oak_log",
    "plan must not write"
  );

  const checkpoint = await call("schematic", {
    action: "checkpoint",
    bounds: {
      min: { x: 44, y: -58, z: 40 },
      max: { x: 46, y: -58, z: 40 },
    },
  });
  const checkpoint_id = checkpoint["checkpoint_id"];
  const tracked = await call("schematic", {
    checkpoint_id,
    regions: [region(44, "stone")],
  });
  assert.equal(tracked["checkpointVerified"], true);
  await call("blocks", {
    action: "set_block",
    x: 45,
    y: -58,
    z: 40,
    block_id: "diamond_block",
  });
  await call(
    "schematic",
    { action: "restore", checkpoint_id, conflict_policy: "abort" },
    true
  );
  assert.equal((await block(45))["block"], "minecraft:diamond_block");
  const restored = await call("schematic", {
    action: "restore",
    checkpoint_id,
    conflict_policy: "overwrite",
  });
  assert.equal(restored["verified"], true);
  assert.equal(
    restored["requestedTotal"],
    2,
    "The third cell was never edited"
  );
  const unchanged = await call("schematic", {
    action: "restore",
    checkpoint_id,
    conflict_policy: "abort",
  });
  assert.equal(unchanged["verified"], true);
  assert.equal(unchanged["fillOps"], 0);
  assert.equal((await block(44))["block"], "minecraft:oak_log");
  assert.equal(object((await block(44))["states"])["pillar_axis"], "x");
  assert.equal((await block(45))["block"], "minecraft:dirt");
  await call("schematic", { action: "discard_checkpoint", checkpoint_id });

  // Determine the engine's stair default before testing omitted state resolution.
  await call("blocks", {
    action: "set_block",
    x: 47,
    y: -58,
    z: 40,
    block_id: "oak_stairs",
  });
  const stairDefault = Number(
    object((await block(47))["states"])["weirdo_direction"]
  );
  const door = { direction: 0, door_hinge_bit: false, open_bit: false };
  await call("schematic", {
    origin: { x: 40, y: -58, z: 40 },
    transform: { mirror: "x", rotation: 90 },
    regions: [
      { x: 0, y: 0, z: 0, block: "oak_stairs" },
      { x: 1, y: 0, z: 0, block: "oak_log", states: { pillar_axis: "x" } },
      { x: 0, y: 0, z: 1, block: "air" },
      { x: 2, y: -1, z: 0, block: "stone" },
      {
        x: 2,
        y: 1,
        z: 0,
        block: "wooden_door",
        states: { ...door, upper_block_bit: true },
      },
      {
        x: 2,
        y: 0,
        z: 0,
        block: "wooden_door",
        states: { ...door, upper_block_bit: false },
      },
    ],
  });
  const read = async (x: number, y: number, z: number) =>
    call("block_query", { op: "get", x, y, z });
  const stairs = await read(41, -58, 42);
  assert.equal(stairs["block"], "minecraft:oak_stairs");
  assert.equal(
    object(stairs["states"])["weirdo_direction"],
    [3, 2, 1, 0][stairDefault]
  );
  assert.equal(object((await read(41, -58, 41))["states"])["pillar_axis"], "z");
  for (const y of [-58, -57]) {
    const actual = await read(41, y, 40);
    assert.equal(actual["block"], "minecraft:wooden_door");
    assert.equal(object(actual["states"])["direction"], 1);
    assert.equal(
      object(actual["states"])["minecraft:cardinal_direction"],
      "west"
    );
    assert.equal(object(actual["states"])["door_hinge_bit"], true);
    assert.equal(object(actual["states"])["upper_block_bit"], y === -57);
  }
  // A caller can provide the cardinal alias alone; its legacy default must not win.
  await call("schematic", {
    origin: { x: 44, y: -58, z: 42 },
    transform: { rotation: 90 },
    regions: [
      { x: 0, y: -1, z: 0, block: "stone" },
      {
        x: 0,
        y: 0,
        z: 0,
        block: "wooden_door",
        states: { "minecraft:cardinal_direction": "north" },
      },
      {
        x: 0,
        y: 1,
        z: 0,
        block: "wooden_door",
        states: {
          "minecraft:cardinal_direction": "north",
          upper_block_bit: true,
        },
      },
    ],
  });
  for (const y of [-58, -57]) {
    const actual = await read(44, y, 42);
    assert.equal(object(actual["states"])["direction"], 3);
    assert.equal(
      object(actual["states"])["minecraft:cardinal_direction"],
      "east"
    );
  }
  console.log(
    "PASS construction: ordered overlaps, bounded preflight, exact RLE, stateful capture, plan, checkpoint conflicts/restore, mirrored rotation/defaults/stairs/logs/doors"
  );
} finally {
  try {
    if (saved) {
      await command(`structure load ${name} 40 -60 40`);
      await command(`structure delete ${name}`);
    }
  } finally {
    try {
      await command(`tickingarea remove ${name}`);
    } finally {
      await client.close();
    }
  }
}
