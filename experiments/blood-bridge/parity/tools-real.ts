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
];

/** Hides what must differ between two runs. */
function settle(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, v: unknown) =>
      ["id", "timestamp", "executionMs"].includes(key) ? undefined : v
    )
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
  "tickingarea remove_all",
])
  await client.sdk.callTool({
    name: "execute_command",
    arguments: { command },
  });

const results: { call: string; result: unknown }[] = [];
for (const [tool, args] of calls) {
  const got = await client.sdk.callTool({ name: tool, arguments: args });
  results.push({
    call: `${tool} ${JSON.stringify(args)}`,
    result: settle(got.structuredContent ?? got.content),
  });
  if (JSON.stringify(args).includes("tickingarea add")) await Bun.sleep(1500);
}

const file = join(tmpdir(), "blood-parity-tools.json");
if (process.env["PARITY_FIRST"] === name || !existsSync(file)) {
  writeFileSync(file, JSON.stringify(results));
  console.log(`${name}: recorded ${results.length} results`);
  for (const { call, result } of results.slice(8, 17))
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
