/** The `scan` tool on real Minecraft: the same volumes from each bridge, and how
 * long they take. Run it through real.sh, with every bridge twice so that drift
 * of the server shows:
 *
 *   parity/real.sh parity/scan-real.ts blood=B ts=T blood2=B ts2=T
 *
 * The first bridge records its results and every later one must match them. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";

const [url, token, name] = process.argv.slice(2);
const shared = process.env["PARITY_DIR"];
assert(url && token && name && shared, "Run this through real.sh");
const record = join(shared, "scan-real.json");
const client = new MinecraftClient({ url, token });
await client.connect();

interface Result {
  success: boolean;
  message: string;
  data: Record<string, unknown> & {
    coverage: { requested: number; complete: boolean };
    nonAir: number;
    readCalls: number;
  };
}
async function call(tool: string, args: Record<string, unknown>) {
  const result = await client.sdk.callTool({ name: tool, arguments: args });
  return result.structuredContent as unknown as Result;
}
const command = (text: string) => call("execute_command", { command: text });
type Corner = [number, number, number];
const scan = ([x, y, z]: Corner, [x2, y2, z2]: Corner, render = {}) =>
  call("scan", {
    action: "inspect",
    bounds: { min: { x, y, z }, max: { x: x2, y: y2, z: z2 } },
    render: { format: "text", ...render },
  });

/** A result without its times and without the TypeScript bridge's snapshot. */
function comparable({ success, message, data }: Result): unknown {
  const { snapshot_id: _id, expires_at: _at, capture: _when, ...rest } = data;
  return {
    success,
    message: message
      .replace(/Snapshot: [\w-]+\. /, "")
      .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME"),
    data: rest,
  };
}

// --- The structure -----------------------------------------------------------

const build = [
  "tickingarea add 0 -64 0 63 -33 63 parity true",
  "gamerule domobspawning false",
  "gamerule dodaylightcycle false",
  "gamerule randomtickspeed 0",
];
const walls = [
  "fill 1 -60 1 14 -55 14 stone_bricks hollow",
  "fill 2 -60 2 13 -60 13 oak_planks",
  'fill 1 -54 1 14 -54 14 oak_slab["minecraft:vertical_half"="top"]',
  "fill 4 -58 1 6 -57 1 glass",
  "fill 9 -58 1 11 -57 1 red_stained_glass",
  "setblock 7 -59 1 wooden_door",
  "fill 1 -59 1 1 -56 1 oak_log",
  'fill 3 -59 12 12 -59 12 oak_log["pillar_axis"="x"]',
  'fill 3 -59 3 3 -59 9 oak_stairs["weirdo_direction"=0]',
  'fill 5 -59 3 5 -59 9 oak_stairs["weirdo_direction"=1,"upside_down_bit"=true]',
  "setblock 8 -56 8 sea_lantern",
  "setblock 9 -59 9 crafting_table",
  // Set into the floor, so that it does not flow.
  "fill 11 -60 5 12 -60 7 water",
  // Alternating layers and stripes, so that most slices hold several blocks.
  ...Array.from(
    { length: 16 },
    (_, i) =>
      `fill 16 ${-60 + i} 0 31 ${-60 + i} 31 ${["stone", "andesite", "diorite", "cobblestone"][i % 4]}`
  ),
  ...Array.from(
    { length: 8 },
    (_, i) => `fill ${17 + i * 2} -60 0 ${17 + i * 2} -45 31 glass`
  ),
  "fill 32 -60 0 63 -58 63 sand",
  "fill 40 -57 8 50 -57 50 snow_layer",
];
const first = !existsSync(record);
if (first) {
  for (const text of build) await command(text);
  await Bun.sleep(2000);
  for (const text of walls) await command(text);
  // Built once, because a new armor stand comes to rest somewhere else.
  await command("summon armor_stand Parity 7 -58 6");
  await command("summon armor_stand 10.5 -58 10.5");
  await Bun.sleep(3000);
}

// --- Comparison --------------------------------------------------------------

const results: Record<string, unknown> = {};
async function keep(what: string, scanned: Promise<Result>, complete = true) {
  const result = await scanned;
  assert(result.success, `${what}: ${result.message}`);
  assert.equal(result.data.coverage.complete, complete, `${what}: coverage`);
  results[what] = comparable(result);
  return result;
}
const house = await keep("house", scan([0, -61, 0], [15, -46, 15]));
assert.match(house.message, /[G#=D*]/);
assert(house.data.nonAir > 700 && house.message.includes("Parity") === false);
assert.equal((house.data["entities"] as unknown[]).length, 2);
await keep("house, cut", scan([0, -61, 0], [15, -46, 15], { cut_y: -58 }));
await keep("one block", scan([8, -56, 8], [8, -56, 8]));
await keep("everything", scan([0, -64, 0], [31, -33, 31]));
await keep("flat", scan([0, -64, 0], [63, -57, 63]));
await keep("air", scan([0, -40, 0], [31, -33, 31]));
await keep("all air, large", scan([32, -50, 0], [63, -19, 31]));
await keep("sparse", scan([32, -57, 0], [63, -26, 31]));
await keep("ground", scan([0, -64, 0], [15, -62, 15]));
// More regions than the world has ticking areas: a leaked one would show.
for (let i = 0; i < 12; i++) {
  const x = 2000 + i * 400;
  await keep(`far ${i}`, scan([x, -64, 90], [x + 19, -45, 109]));
}
if (!first) {
  const recorded = JSON.parse(readFileSync(record, "utf8")) as {
    name: string;
    results: unknown;
  };
  assert.deepEqual(
    results,
    recorded.results,
    `${name} and ${recorded.name} differ`
  );
  console.log(
    `${Object.keys(results).length} volumes equal to those of ${recorded.name}`
  );
} else {
  writeFileSync(record, JSON.stringify({ name, results }));
  console.log(`${Object.keys(results).length} volumes recorded`);
}

// --- Time --------------------------------------------------------------------

async function time(what: string, count: number, work: () => Promise<Result>) {
  const times: number[] = [];
  let calls = 0;
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    const { data } = await work();
    times.push(performance.now() - start);
    assert(data.coverage.complete);
    calls = data.readCalls;
  }
  times.sort((a, b) => a - b);
  const at = (q: number) => times[Math.floor(q * (count - 1))]!.toFixed(0);
  console.log(
    `${what}: median ${at(0.5)} ms, fastest ${at(0)} ms, slowest ${at(1)} ms (${count} scans of ${calls} reads)`
  );
}
await time("16x16x16", 30, () => scan([0, -61, 0], [15, -46, 15]));
await time("32x32x32", 5, () => scan([0, -64, 0], [31, -33, 31]));
// The most cells that a scan may have, too, but spread over 16 chunks.
await time("64x8x64", 4, () => scan([0, -64, 0], [63, -57, 63]));
await time("32x32x32 of air", 6, () => scan([32, -50, 0], [63, -19, 31]));
// Each box is new, so it is read without the shortcut for a known mixed box.
let next = 0;
await time("32x32x32, first time", 3, () => {
  const dx = next++;
  return scan([dx, -64, 0], [dx + 31, -33, 31]);
});
process.exit(0);
