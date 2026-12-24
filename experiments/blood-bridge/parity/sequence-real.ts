/**
 * Runs the same batches, sequences, `system` and `camera` calls through each bridge on a real
 * server. See real.sh.
 *
 * The first bridge records its results and every later one must match them. The test server has no
 * players, so `camera`, titles and other calls for a player only show their refusals here.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";

const [url, token, name] = process.argv.slice(2);
assert(url && token && name);
const client = new MinecraftClient({ url, token });
await client.connect();

type Args = Record<string, unknown>;
const step = (tool: string, args: Args, more: Args = {}): Args => ({
  tool,
  arguments: args,
  ...more,
});
const run = (command: string, more: Args = {}): Args =>
  step("execute_command", { command }, more);
const sequence = (...steps: Args[]): [string, Args] => ["sequence", { steps }];
const batch = (commands: string[], stop_on_error?: boolean): [string, Args] => [
  "batch",
  { commands, ...(stop_on_error === undefined ? {} : { stop_on_error }) },
];
const system = (category: string, action: string, more: Args = {}): Args => ({
  category,
  action,
  ...more,
});
const score = (action: string, more: Args = {}): [string, Args] => [
  "system",
  system("scoreboard", action, more),
];
const row = (count: number, y: number, block: string) =>
  Array.from(
    { length: count },
    (_, i) => `setblock ${i % 16} ${y} ${Math.floor(i / 16) % 16} ${block}`
  );
const parity = { objective_id: "parity" };
const box = (y: number) => ({
  op: "find",
  from: { x: 0, y, z: 0 },
  to: { x: 15, y: y + 3, z: 15 },
});

const calls: [string, Args][] = [
  // Batches near and far from loaded chunks, whole, partial and stopped.
  batch(["time set 1000", "weather clear"]),
  batch(row(16, -58, "stone")),
  batch(row(16, -58, "stone")),
  batch(["setblock 0 -57 0 gold_block", "no_such_command", "say after"]),
  batch(["setblock 1 -57 0 gold_block", "no_such_command", "say after"], true),
  batch([
    "setblock 4000 -58 4000 gold_block",
    "fill 4001 -58 4000 4005 -58 4004 glass",
  ]),
  ["block_query", { op: "get", x: 4000, y: -58, z: 4000 }],
  batch(row(26, -56, "glass")),
  batch(row(300, -56, "oak_planks")),
  batch([
    ...row(256, -55, "stone"),
    ...row(256, -54, "glass"),
    ...row(100, -53, "dirt"),
  ]),
  ["block_query", { ...box(-56), blockType: "glass" }],
  batch(["setblock ~ ~ ~ stone", "kill @e[type=armor_stand]"]),
  batch(["\u0001", ""]),
  // Scores of names that are not players.
  score("create_objective", { ...parity, display_name: "Par ity" }),
  score("create_objective", parity),
  score("list_objectives"),
  score("set_score", { ...parity, player_name: "bot", score: 5 }),
  score("add_score", { ...parity, player_name: "bot", score: -7 }),
  score("remove_score", { ...parity, player_name: "bot", score: 1.5 }),
  score("remove_score", { ...parity, player_name: "bot", score: 1 }),
  // Names that a command needs in quotes.
  score("set_score", { ...parity, player_name: "Ann Lee", score: 5 }),
  score("create_objective", {
    objective_id: "quoted",
    display_name: 'a "b" c',
  }),
  score("get_score", { ...parity, player_name: "bot" }),
  score("get_score", { ...parity, player_name: "nobody" }),
  score("get_score", { objective_id: "missing", player_name: "bot" }),
  score("get_all_scores", { player_name: "bot" }),
  score("get_score", parity),
  score("set_display", { display_slot: "sidebar", ...parity }),
  score("set_display", {
    display_slot: "list",
    ...parity,
    sort_order: "descending",
  }),
  score("set_display", { display_slot: "belowname", ...parity }),
  score("set_display", { display_slot: "sidebar" }),
  score("reset_score", { ...parity, player_name: "bot" }),
  score("get_all_scores", { player_name: "bot" }),
  score("remove_objective", parity),
  score("remove_objective", parity),
  ["system", system("screen", "show_title", { title: "a" })],
  ["system", system("screen", "clear_title", { player_name: "Nobody" })],
  ["camera", { action: "reset", all_players: true }],
  [
    "camera",
    { action: "smooth_move", x: 0, y: 0, z: 0, player_name: "Nobody" },
  ],
  // Sequences.
  sequence(
    step("blocks", {
      action: "fill_area",
      x: 2,
      y: -52,
      z: 2,
      x2: 5,
      y2: -50,
      z2: 5,
      block_id: "stone",
    }),
    step("block_query", { op: "get", x: 3, y: -51, z: 3 }, { wait_time: 0.3 }),
    { type: "wait", wait_time: 0.5 },
    { tool: "world", type: "set_time", time: 6000 },
    { tool: "effects", type: "list", player: "Nobody", on_error: "continue" },
    step(
      "batch",
      { commands: ["setblock 9 -52 9 glass", "nope"] },
      { on_error: "continue" }
    ),
    step("biome", { op: "get", x: 8, y: -58, z: 8 }),
    step("build_shape", {
      shape: "sphere",
      params: { centerX: 8, centerY: -52, centerZ: 8, radius: 2 },
    }),
    step("entities", { op: "count", entityType: "minecraft:armor_stand" }),
    run("say done")
  ),
  sequence(run("nope", { on_error: "retry" }), run("say never")),
  sequence(run("say a"), step("world", { action: "set_time", time: -1 })),
  sequence(
    run("say a"),
    step("camera", { action: "reset", all_players: true }),
    run("b")
  ),
  sequence(...Array.from({ length: 30 }, (_, i) => run(`say step ${i}`))),
  [
    "world",
    {
      action: "sequence",
      steps: [
        { type: "set_time", time: 1000, wait_time: 0.2 },
        { type: "set_weather", weather: "rain", duration: 100 },
        { type: "get_players" },
        { type: "wait", wait_time: 0.1 },
        { type: "set_weather", weather: "clear" },
      ],
    },
  ],
  [
    "blocks",
    {
      action: "sequence",
      steps: [
        { type: "set_block", x: 6000, y: -58, z: 6000, block_id: "gold_block" },
        {
          type: "set_block",
          x: 1,
          y: -50,
          z: 1,
          block_id: "stone",
          mode: "keep",
        },
        {
          type: "set_block",
          x: 1,
          y: -50,
          z: 1,
          block_id: "glass",
          mode: "keep",
        },
        { type: "get_top_solid_block", x: 1, z: 1 },
      ],
    },
  ],
  ["player", { action: "sequence", steps: [{ type: "list_all_players" }] }],
  [
    "system",
    {
      ...system("sequence", "run"),
      steps: [
        { type: "scoreboard", action: "list_objectives" },
        { type: "screen", action: "clear_title" },
      ],
    },
  ],
];

/** Hides what must differ between two runs, and how each bridge words a bad step. */
function settle(value: unknown): unknown {
  const changing = ["id", "timestamp", "executionMs", "nativeMs", "durationMs"];
  return JSON.parse(
    JSON.stringify(value, (key, v: unknown) => {
      if (changing.includes(key)) return undefined;
      return key === "message" && typeof v === "string"
        ? v.replace(/^(Invalid \w+ step: )[^]*/, "$1")
        : v;
    }).replace(
      /(?:\d{13}_)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g,
      "UUID"
    )
  );
}

const command = async (text: string) => {
  await client.sdk.callTool({
    name: "execute_command",
    arguments: { command: text },
  });
};
// Every bridge starts with the same blocks, and with far places that nothing has loaded lately.
await command("tickingarea remove_all");
await command("tickingarea add 0 -64 0 15 -45 15 parity");
await Bun.sleep(1500);
await command("fill 0 -60 0 15 -45 15 air");
await command("scoreboard objectives remove parity");
await command("scoreboard objectives remove quoted");
// Where a batch places a block relative to its own position.
await command("setblock ~ ~ ~ air");
for (const [x, z] of [
  [4000, 4000],
  [6000, 6000],
])
  await client.sdk.callTool({
    name: "blocks",
    arguments: {
      action: "fill_area",
      x,
      y: -58,
      z,
      x2: x! + 9,
      y2: -58,
      z2: z! + 9,
      block_id: "air",
    },
  });

const results: { call: string; result: unknown; ms: number }[] = [];
for (const [tool, args] of calls) {
  const started = performance.now();
  const got = await client.sdk.callTool({ name: tool, arguments: args });
  results.push({
    call: `${tool} ${JSON.stringify(args)}`,
    result: settle(got.structuredContent ?? got.content),
    ms: Math.round(performance.now() - started),
  });
}
await command("tickingarea remove_all");

// real.sh gives the runs that it compares a folder of their own.
const file = join(
  process.env["PARITY_DIR"] ?? tmpdir(),
  "blood-parity-sequence.json"
);
if (!existsSync(file)) {
  writeFileSync(file, JSON.stringify(results));
  console.log(`${name}: recorded ${results.length} results`);
  for (const { call, result, ms } of results)
    console.log(
      `  ${ms} ms ${call.slice(0, 70)} -> ${JSON.stringify(result).slice(0, 150)}`
    );
  process.exit(0);
}
const wanted = JSON.parse(readFileSync(file, "utf8")) as typeof results;
let wrong = 0;
results.forEach((got, i) => {
  try {
    assert.deepEqual(got.result, wanted[i]!.result);
  } catch {
    wrong++;
    console.log(
      `DIFFERENT ${got.call.slice(0, 300)}\n  first: ${JSON.stringify(wanted[i]!.result)}\n  ${name}: ${JSON.stringify(got.result)}`
    );
  }
});
const total = (list: typeof results) =>
  list.reduce((sum, { ms }) => sum + ms, 0);
console.log(
  `${name}: ${results.length - wrong} of ${results.length} match, in ${total(results)} ms, the first bridge took ${total(wanted)} ms`
);
for (const [i, { call, ms }] of results.entries())
  if (Math.abs(ms - wanted[i]!.ms) > 400)
    console.log(`  ${ms} ms, first ${wanted[i]!.ms} ms: ${call.slice(0, 100)}`);
process.exit(wrong ? 1 : 0);
