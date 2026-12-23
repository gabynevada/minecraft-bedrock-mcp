/**
 * Runs the same tool calls through each bridge on a real server. See real.sh.
 *
 * The first bridge records its results and every later one must match them.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";

const [url, token, name] = process.argv.slice(2);
assert(url && token && name);
const client = new MinecraftClient({ url, token });
await client.connect();

/** Armor stands stay where they are put, so both bridges see them at the same places. */
const stand = {
  op: "spawn",
  entityType: "armor_stand",
  x: 9,
  y: -60,
  z: 9,
  radius: 4,
  owned: true,
};
const nearby = { x: 9, y: -60, z: 9, maxDistance: 12 };
const origin = { x: 0, z: 0 };
const cube = { x: 2, y: -58, z: 2, x2: 5, y2: -56, z2: 5 };
const calls: [string, Record<string, unknown>][] = [
  ["execute_command", { command: "gamerule dodaylightcycle false" }],
  ["execute_command", { command: "fill 0 -60 0 15 -50 15 air" }],
  ["execute_command", { command: "tickingarea add 0 -64 0 15 -50 15 tools" }],
  ["world", { action: "set_time", time: 6000 }],
  ["world", { action: "get_players" }],
  ["world", { action: "set_weather", weather: "clear" }],
  ["world", { action: "send_message", message: 'hé "quotes" \\ done' }],
  ["blocks", { action: "fill_area", ...cube, block_id: "stone" }],
  [
    "blocks",
    { action: "fill_area", ...cube, block_id: "glass", mode: "hollow" },
  ],
  [
    "blocks",
    {
      action: "set_block",
      x: 8,
      y: -58,
      z: 8,
      block_id: "oak_log",
      states: { pillar_axis: "x" },
    },
  ],
  [
    "blocks",
    { action: "set_block", x: 9, y: -58, z: 8, block_id: "not_a_block" },
  ],
  [
    "blocks",
    { action: "set_block", x: 5000, y: -58, z: 5000, block_id: "gold_block" },
  ],
  ["blocks", { action: "get_top_solid_block", x: 3, z: 3 }],
  ["block_query", { op: "get", x: 8, y: -58, z: 8 }],
  [
    "block_query",
    {
      op: "get_many",
      locations: [
        { x: 3, y: -57, z: 3 },
        { x: 2, y: -57, z: 2 },
        { x: 90000, y: 0, z: 0 },
      ],
    },
  ],
  [
    "block_query",
    {
      op: "find",
      from: { x: 0, y: -59, z: 0 },
      to: { x: 9, y: -55, z: 9 },
      blockType: "oak_log",
    },
  ],
  ["effects", { op: "list", player: "Nobody" }],
  ["sounds", { op: "play_world", sound: "random.levelup", x: 3, y: -57, z: 3 }],
  ...storeCalls(),
  // Nobody is online, so these show the answers for a missing player.
  ["player", { action: "list_all_players" }],
  ["player", { action: "get_info" }],
  ["player", { action: "get_location", player_name: "Nobody" }],
  ["player", { action: "send_message", message: "hi", player_name: "Nobody" }],
  ["entities", { ...stand, count: 6 }],
  ["entities", { op: "query", entityType: "armor_stand", ...nearby }],
  ["entities", { op: "group_query", group_id: "$GROUP" }],
  ["entities", { op: "tag_add", ...nearby, closest: 2, tagName: "near" }],
  ["entities", { op: "count", tags: ["near"] }],
  ["entities", { op: "tag_remove", tags: ["near"], tagName: "near" }],
  ["entities", { op: "count", tags: ["near"] }],
  ["entities", { op: "group_remove", group_id: "$GROUP" }],
  ["entities", { op: "group_remove", group_id: "$GROUP" }],
  ["entities", { op: "count", entityType: "minecraft:armor_stand" }],
  ["entities", { ...stand, count: 9, pattern: "grid" }],
  ["entities", { op: "remove", entityType: "armor_stand", ...nearby }],
  ["entities", { op: "group_query", group_id: "$GROUP" }],
  ["entities", { ...stand, count: 5, pattern: "scatter", seed: 42 }],
  ["entities", { op: "group_remove", group_id: "$GROUP" }],
  // Far from everything, so this needs the temporary loading area.
  ["entities", { ...stand, count: 3, x: 7000, z: -7000 }],
  ["entities", { ...stand, count: 2, entityType: "not_an_entity" }],
  ["entities", { ...stand, count: 1, y: 400 }],
  ["entities", { op: "query", entityType: "not_an_entity" }],
  ["entities", { op: "count", closest: 1 }],
  ["entities", { op: "group_query", group_id: crypto.randomUUID() }],
  ["biome", { op: "list" }],
  ["biome", { op: "list", filter: "nether" }],
  ["biome", { op: "get", x: 8.5, y: -58, z: 8 }],
  ["biome", { op: "get", x: 90000, z: 0 }],
  ["biome", { op: "get" }],
  ["biome", { op: "get", player: "Nobody" }],
  ["biome", { op: "locate", biome: "Cherry Grove", ...origin }],
  ["biome", { op: "locate", biome: "snowy plains", x: 3000, z: -2000 }],
  ["biome", { op: "locate", biome: "lush", max_radius: 4000, ...origin }],
  ["biome", { op: "locate", biome: "plains", ...origin }],
  ["biome", { op: "locate", biome: "plains", x: 90000, z: 0 }],
  ["biome", { op: "locate", biome: "crimson", ...origin }],
  ["biome", { op: "locate", biome: "end", ...origin }],
  [
    "biome",
    { op: "locate", biome: "mushroom fields", max_radius: 64, ...origin },
  ],
  ["biome", { op: "locate", biome: "ice", ...origin }],
];

/** Writes, reads and deletes values of every kind, so that nothing is left for the next bridge. */
function storeCalls(): [string, Record<string, unknown>][] {
  const values: unknown[] = [
    "text",
    "",
    "5",
    "1e999",
    'é 😀 \u2028 " \\ \n \u0001',
    0,
    -1.5,
    1e-7,
    123456789012,
    true,
    false,
    null,
    [],
    { b: 1, 10: 2, 9: { a: [1.5, null, "é"] } },
    "x".repeat(8000),
  ];
  const world = (op: string, more: object = {}): [string, object] => [
    "persistent_data",
    { op, scope: "world", ...more },
  ];
  const nobody = { scope: "player", player: "Nobody" };
  const calls = [
    world("list_keys"),
    ...values.flatMap((value, i) => [
      world("set", { key: `parity ${i}`, value }),
      world("get", { key: `parity ${i}` }),
    ]),
    // More than Bedrock keeps in one string, though within the bridge's own limit.
    world("set", { key: "parity long", value: "x".repeat(32 * 1024) }),
    world("set", { key: "parity 0", value: 'odd key " é' }),
    world("set", { key: 'parity " \\ é 😀', value: 1 }),
    world("get", { key: 'parity " \\ é 😀' }),
    world("get", { key: "never set" }),
    world("set", { key: "mcp_agents:parity", value: 1 }),
    world("delete", { key: "mcp_agents:parity" }),
    world("list_keys"),
    ...[...values.keys(), "long", '" \\ é 😀', "never set"].map((name) =>
      world("delete", { key: `parity ${name}` })
    ),
    world("get", { key: "parity 0" }),
    world("list_keys"),
    ...[
      { op: "list_keys" },
      { op: "get", key: "k" },
      { op: "set", key: "k", value: 1 },
      { op: "delete", key: "k" },
    ].map((call): [string, object] => [
      "persistent_data",
      { ...call, ...nobody },
    ]),
  ];
  return calls as [string, Record<string, unknown>][];
}

/**
 * Hides what must differ between two runs. Bedrock lists stored keys in an order that depends on
 * what the world held before: two runs of the TypeScript bridge differ too. So keys are sorted.
 */
function settle(value: unknown): unknown {
  const changing = ["id", "timestamp", "executionMs", "nativeMs"];
  return JSON.parse(
    JSON.stringify(value, (key, v: unknown) => {
      if (changing.includes(key)) return undefined;
      if (!Array.isArray(v)) return v;
      if (/^(?:entity|unavailable)_ids$/.test(key)) return v.length;
      if (key === "keys")
        return (v as string[]).toSorted((a, b) => (a < b ? -1 : 1));
      return v as unknown[];
    }).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "UUID")
  );
}

// Clear what the previous bridge left behind.
for (const command of [
  "tickingarea remove_all",
  "tickingarea add 0 -64 0 15 -50 15 reset",
])
  await client.sdk.callTool({
    name: "execute_command",
    arguments: { command },
  });
await Bun.sleep(1000);
for (const command of [
  "fill 0 -60 0 15 -50 15 stone",
  "kill @e[type=armor_stand]",
  "tickingarea remove_all",
])
  await client.sdk.callTool({
    name: "execute_command",
    arguments: { command },
  });

const results: { call: string; result: unknown }[] = [];
/** The newest group, which `$GROUP` stands for. */
let group = "";
for (const [tool, args] of calls) {
  const got = await client.sdk.callTool({
    name: tool,
    arguments:
      args["group_id"] === "$GROUP" ? { ...args, group_id: group } : args,
  });
  const data = (got.structuredContent as { data?: { group_id?: string } })
    ?.data;
  if (args["op"] === "spawn") group = data?.group_id ?? "";
  results.push({
    call: settle(`${tool} ${JSON.stringify(args)}`) as string,
    result: settle(got.structuredContent ?? got.content),
  });
  if (JSON.stringify(args).includes("tickingarea add")) await Bun.sleep(1500);
}

// real.sh gives the runs that it compares a folder of their own.
const file = join(
  process.env["PARITY_DIR"] ?? tmpdir(),
  "blood-parity-tools.json"
);
if (process.env["PARITY_FIRST"] === name || !existsSync(file)) {
  writeFileSync(file, JSON.stringify(results));
  console.log(`${name}: recorded ${results.length} results`);
  for (const { call, result } of results.slice(8))
    console.log(
      `  ${call.slice(0, 70)} -> ${JSON.stringify(result).slice(0, 130)}`
    );
  process.exit(0);
}
const wanted = JSON.parse(readFileSync(file, "utf8")) as typeof results;
rmSync(file);
let wrong = 0;
results.forEach((got, i) => {
  try {
    assert.deepEqual(got, wanted[i]);
  } catch {
    wrong++;
    console.log(
      `DIFFERENT ${got.call}\n  first: ${JSON.stringify(wanted[i]!.result)}\n  ${name}: ${JSON.stringify(got.result)}`
    );
  }
});
console.log(`${name}: ${results.length - wrong} of ${results.length} match`);
process.exit(wrong ? 1 : 0);
