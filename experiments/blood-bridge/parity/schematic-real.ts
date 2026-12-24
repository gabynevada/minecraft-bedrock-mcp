/**
 * Reads, plans, places and restores structures on real Minecraft with each bridge. Run it through
 * real.sh:
 *
 *   parity/real.sh parity/schematic-real.ts blood=/tmp/blood-bridge ts=../../dist/bedrock-mcp
 *
 * The first bridge records every result, and the blocks that stand after each step. Every later one
 * starts from the same empty ground and must match.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";
import { randomFrom } from "./build-geometry.js";

const [url, token, name] = process.argv.slice(2);
const shared = process.env["PARITY_DIR"];
assert(url && token && name && shared, "Run this through real.sh");
const record = join(shared, "schematic-real.json");
const client = new MinecraftClient({ url, token });
await client.connect();

type Json = Record<string, unknown>;
interface Result {
  success: boolean;
  message: string;
  data?: Json;
  delivery?: { uri?: string };
}
type Corner = [x: number, y: number, z: number];

/** The TypeScript bridge keeps large results as pages of a resource. */
async function retained(index: string): Promise<Result> {
  const read = async (uri: string) => {
    const { contents } = await client.sdk.readResource({ uri });
    return JSON.parse((contents[0] as { text: string }).text) as Json;
  };
  let text = "";
  let next = (await read(index))["first"];
  while (typeof next === "string") {
    const page = await read(next);
    text += page["chunk"] as string;
    next = page["next"];
  }
  return JSON.parse(text) as Result;
}
async function call(tool: string, args: Json): Promise<Result> {
  const answer = await client.sdk.callTool({ name: tool, arguments: args });
  const result = answer.structuredContent as unknown as Result | undefined;
  assert(result, JSON.stringify(answer.content).slice(0, 500));
  return result.delivery?.uri ? retained(result.delivery.uri) : result;
}
const command = (text: string) => call("execute_command", { command: text });
const at = ([x, y, z]: Corner) => ({ x, y, z });
const bounds = (min: Corner, max: Corner) => ({ min: at(min), max: at(max) });
const box = (a: Corner, b: Corner, block: string, states?: Json) => ({
  ...at(a),
  x2: b[0],
  y2: b[1],
  z2: b[2],
  block,
  ...(states ? { states } : {}),
});
const cell = (p: Corner, block: string, states?: Json) => ({
  ...at(p),
  block,
  ...(states ? { states } : {}),
});

const FLOOR = -60;
const FAR = 3000;
/** The ground that every step uses, and one that no player keeps loaded. */
const AREA = [
  [0, FLOOR, 0],
  [47, FLOOR + 27, 47],
] as [Corner, Corner];
const FAR_AREA = [
  [FAR, 90, FAR],
  [FAR + 40, 110, FAR + 40],
] as [Corner, Corner];

/** A hut with everything that has a direction. */
const HUT = [
  box([0, 0, 0], [6, 0, 6], "stone_bricks"),
  box([0, 1, 0], [6, 3, 6], "oak_planks"),
  box([1, 1, 1], [5, 3, 5], "air"),
  box([0, 1, 0], [0, 3, 0], "oak_log"),
  box([6, 1, 6], [6, 3, 6], "oak_log", { pillar_axis: "y" }),
  box([0, 4, 0], [6, 4, 0], "oak_log", { pillar_axis: "x" }),
  box([0, 4, 6], [6, 4, 6], "oak_stairs", { weirdo_direction: 3 }),
  box([0, 4, 1], [0, 4, 5], "oak_stairs", {
    weirdo_direction: 1,
    upside_down_bit: true,
  }),
];
/** Blocks with two names for one state. */
const TWO_NAMES = [
  box([1, 4, 1], [5, 4, 5], "oak_slab", { "minecraft:vertical_half": "top" }),
  cell([5, 1, 1], "chest", { "minecraft:cardinal_direction": "west" }),
  cell([1, 2, 1], "observer", { "minecraft:facing_direction": "south" }),
  cell([2, 1, 3], "fence_gate", { "minecraft:cardinal_direction": "west" }),
  cell([4, 1, 3], "unpowered_repeater", { direction: 1 }),
  cell([3, 1, 4], "furnace", { facing_direction: 4 }),
];
const DOORS = [
  cell([3, 2, 0], "wooden_door", { upper_block_bit: true }),
  cell([3, 1, 0], "wooden_door", { direction: 1 }),
  cell([3, 2, 6], "iron_door", {
    upper_block_bit: true,
    "minecraft:cardinal_direction": "north",
  }),
  cell([3, 1, 6], "iron_door", { "minecraft:cardinal_direction": "north" }),
];
const BED = [
  cell([2, 1, 3], "bed", { direction: 0, head_piece_bit: true }),
  cell([2, 1, 2], "bed", { direction: 0 }),
];
const random = randomFrom(7);
const mosaic = Array.from({ length: 16 * 4 * 16 }, () => [
  1,
  Math.floor(random() * 4),
]);
const scattered = Array.from({ length: 60 }, (_, i) => {
  const p: Corner = [
    Math.floor(random() * 38),
    Math.floor(random() * 18),
    Math.floor(random() * 38),
  ];
  return box(
    p,
    p.map((n) => n + Math.floor(random() * 5)) as Corner,
    ["glass", "stone", "air", "gold_block", "oak_log"][i % 5]!
  );
});

interface Step {
  what: string;
  /** `CAPTURE` stands for the last captured structure, and `CHECKPOINT` for the last handle. */
  args?: Json;
  tool?: string;
  /** Something another player does first. */
  first?: string;
  fails?: boolean;
  far?: boolean;
  /** What stands stays for the next step. */
  stays?: boolean;
}
const TURNS = [0, 90, 180, 270].flatMap((rotation) => [
  { rotation },
  { rotation, mirror: rotation % 180 ? "x" : "z" },
]);
const origin = at([10, FLOOR, 12]);
const region = bounds([10, FLOOR, 12], [18, FLOOR + 6, 20]);
const handle = { checkpoint_id: "CHECKPOINT" };
const STEPS: Step[] = [
  {
    what: "hut, planned",
    args: { action: "plan", regions: [...HUT, ...TWO_NAMES], origin },
  },
  {
    what: "hut with doors and a bed",
    args: { regions: [...HUT, ...TWO_NAMES, ...DOORS, ...BED], origin },
  },
  ...TURNS.flatMap((transform): Step[] => [
    {
      what: `hut turned ${JSON.stringify(transform)}`,
      args: { regions: [...HUT, ...TWO_NAMES, ...DOORS], origin, transform },
    },
  ]),
  {
    // The pack refuses a block whose two names disagree, so a turn must change both.
    what: "blocks with two names for a state, turned",
    args: { regions: TWO_NAMES, origin, transform: { rotation: 90 } },
  },
  {
    what: "a bed cannot turn",
    args: { regions: BED, origin, transform: { rotation: 90 } },
    fails: true,
  },
  {
    what: "a mosaic",
    args: {
      palette: ["", "stone", "white_wool", "oak_log"],
      paletteStates: [{}, {}, {}, { pillar_axis: "z" }],
      size: [16, 4, 16],
      voxels: mosaic,
      origin,
    },
  },
  {
    what: "a mosaic, turned and with air",
    args: {
      palette: ["air", "stone", "white_wool", "oak_log"],
      paletteStates: [{}, {}, {}, { pillar_axis: "z" }],
      size: [16, 4, 16],
      voxels: mosaic,
      origin,
      air_mode: "place",
      transform: { rotation: 270 },
    },
  },
  {
    what: "boxes that overlap",
    args: { regions: scattered, origin: { y: FLOOR } },
  },
  {
    what: "a block of 40,000",
    args: { regions: [box([2, FLOOR, 2], [41, FLOOR + 24, 41], "stone")] },
  },
  {
    what: "blocks and states that do not exist",
    args: {
      regions: [
        cell([1, 0, 1], "no_such_block"),
        cell([3, 0, 1], "stone"),
        cell([5, 0, 1], "oak_log", { pillar_axis: "sideways" }),
        cell([7, 0, 1], "stone", { odd: 1 }),
      ],
      origin,
    },
    fails: true,
  },
  {
    what: "a block that does not exist, turned",
    args: {
      regions: [cell([1, 0, 1], "no_such_block")],
      origin,
      transform: { rotation: 90 },
    },
    fails: true,
  },
  {
    what: "far away",
    args: { regions: [...HUT, ...DOORS], origin: at(FAR_AREA[0]) },
    far: true,
  },
  {
    what: "far away in several tasks",
    args: {
      regions: scattered.slice(0, 40),
      origin: at(FAR_AREA[0]),
      transform: { rotation: 90 },
    },
    far: true,
  },
  // Read a structure and place it elsewhere.
  {
    what: "the original",
    args: { regions: [...HUT, ...DOORS, ...BED], origin },
    stays: true,
  },
  {
    what: "read",
    tool: "block_query",
    args: { op: "read", bounds: region },
    stays: true,
  },
  {
    what: "read some blocks",
    tool: "block_query",
    args: {
      op: "read",
      bounds: region,
      palette: ["oak_log", "wooden_door"],
      format: "full",
    },
    stays: true,
  },
  {
    what: "read much air",
    tool: "block_query",
    args: {
      op: "read",
      bounds: bounds([0, 0, 0], [31, 31, 31]),
      format: "rle",
    },
    stays: true,
  },
  {
    what: "read far away",
    tool: "block_query",
    args: { op: "read", bounds: bounds([-3000, -64, 500], [-2990, -55, 510]) },
    stays: true,
  },
  { what: "capture", args: { action: "capture", bounds: region }, stays: true },
  {
    what: "place what was captured",
    args: { CAPTURE: true, origin: at([25, FLOOR + 3, 25]) },
  },
  // Checkpoints.
  {
    what: "the original again",
    args: { regions: [...HUT, ...DOORS, ...BED], origin },
    stays: true,
  },
  {
    what: "checkpoint",
    args: { action: "checkpoint", bounds: region },
    stays: true,
  },
  {
    what: "a change that is followed",
    args: {
      regions: [box([1, 1, 1], [5, 1, 5], "red_wool")],
      origin,
      ...handle,
    },
    stays: true,
  },
  {
    what: "a change by another player",
    first: `setblock 13 ${FLOOR + 1} 12 air`,
    args: { action: "restore", ...handle, conflict_policy: "abort" },
    fails: true,
    stays: true,
  },
  {
    what: "restore",
    args: { action: "restore", ...handle, conflict_policy: "overwrite" },
    stays: true,
  },
  {
    what: "restore again",
    args: { action: "restore", ...handle, conflict_policy: "abort" },
    stays: true,
  },
  {
    what: "outside the checkpoint",
    args: { regions: [cell([0, 9, 0], "stone")], origin, ...handle },
    fails: true,
    stays: true,
  },
  { what: "discard", args: { action: "discard_checkpoint", ...handle } },
];

async function clear([low, high]: [Corner, Corner]): Promise<void> {
  // A command fills at most 32768 blocks.
  for (let y = low[1]; y <= high[1]; y += 14)
    await command(
      `fill ${low[0]} ${y} ${low[2]} ${high[0]} ${Math.min(y + 13, high[1])} ${high[2]} air`
    );
}

/** What stands in an area, read without the tools under test: every block but air, or the number
 * of each kind when there are too many. */
async function blocksOf([low, high]: [Corner, Corner]): Promise<string[]> {
  const cells: Json[] = [];
  for (let y = low[1]; y <= high[1]; y++)
    for (let z = low[2]; z <= high[2]; z++)
      for (let x = low[0]; x <= high[0]; x++) cells.push({ x, y, z });
  if (cells.length > 12_000) {
    const slabs: string[] = [];
    for (let y = low[1]; y <= high[1]; y += 8) {
      const scan = await call("scan", {
        action: "inspect",
        bounds: bounds(
          [low[0], y, low[2]],
          [high[0], Math.min(y + 7, high[1]), high[2]]
        ),
        render: { format: "text" },
      });
      assert(scan.success, scan.message);
      slabs.push(
        JSON.stringify([y, scan.data!["nonAir"], scan.data!["materials"]])
      );
    }
    return slabs;
  }
  const found: string[] = [];
  for (let i = 0; i < cells.length; i += 200 * 16) {
    const slices = [];
    for (let k = i; k < Math.min(i + 200 * 16, cells.length); k += 200)
      slices.push(
        call("block_query", {
          op: "get_many",
          locations: cells.slice(k, k + 200),
        })
      );
    for (const slice of await Promise.all(slices)) {
      assert(slice.success, slice.message);
      for (const b of slice.data!["blocks"] as Json[])
        if (b["block"] !== "minecraft:air") found.push(JSON.stringify(b));
    }
  }
  return found;
}

/** Where a step changed something, and one block around that. */
function touched({ data }: Result): [Corner, Corner] {
  const box = data?.["bounds"] as Record<string, number> | null | undefined;
  if (!box || box["minX"] === undefined)
    return [cornerOf(region.min, -1), cornerOf(region.max, 1)];
  const { minX, minY, minZ, maxX, maxY, maxZ } = box as Record<string, number>;
  return [
    [minX! - 1, Math.max(FLOOR, minY! - 1), minZ! - 1],
    [maxX! + 1, maxY! + 1, maxZ! + 1],
  ];
}
function cornerOf(
  { x, y, z }: { x: number; y: number; z: number },
  by: number
): Corner {
  return [x + by, Math.max(FLOOR, y + by), z + by];
}

let checkpoint = "";
let capture: Json = {};
/** The result without what is different every time. */
function comparable({ data, ...result }: Result): unknown {
  if (!data) return result;
  const {
    capture: _when,
    expires_at: _until,
    checkpoint_id: id,
    ...rest
  } = data;
  return {
    ...result,
    data: { ...rest, ...(id ? { id: id === checkpoint } : {}) },
  };
}

const first = !existsSync(record);
if (first) {
  for (const step of [
    "gamerule domobspawning false",
    "gamerule dodaylightcycle false",
    "gamerule randomtickspeed 0",
    "gamerule dotiledrops false",
    `tickingarea add 0 -64 0 47 -20 47 parity true`,
  ])
    await command(step);
  await Bun.sleep(3000);
}
await clear(AREA);

interface Done {
  result: unknown;
  blocks: string[];
}
const done: Record<string, Done> = {};
const times: string[] = [];
/** Steps that did not end as planned. The bridges may still agree on them. */
const odd: string[] = [];
let placed = 0;
for (const step of STEPS) {
  if (step.first) await command(step.first);
  let args: Json = { ...step.args };
  if (args["CAPTURE"]) {
    delete args["CAPTURE"];
    args = { ...capture, ...args };
  }
  if (args["checkpoint_id"]) args["checkpoint_id"] = checkpoint;
  const started = performance.now();
  const result = await call(step.tool ?? "schematic", args);
  times.push(`${step.what} ${(performance.now() - started).toFixed(0)}`);
  if (result.success === !!step.fails)
    odd.push(
      `${step.what}: ${result.message} ${JSON.stringify(result.data?.["failures"] ?? "")}`
    );
  if (args["action"] === "checkpoint")
    checkpoint = result.data!["checkpoint_id"] as string;
  if (args["action"] === "capture") capture = result.data!["result"] as Json;
  const area = step.far ? FAR_AREA : AREA;
  if (step.far) {
    // Nothing is loaded there by itself, so hold it while looking.
    const [low, high] = FAR_AREA;
    await command(
      `tickingarea add ${low.join(" ")} ${high.join(" ")} look true`
    );
    await Bun.sleep(1500);
  }
  const looks = !step.tool && args["action"] !== "capture";
  const blocks = looks ? await blocksOf(touched(result)) : [];
  done[step.what] = { result: comparable(result), blocks };
  placed += blocks.length;
  if (blocks.length && !step.stays) await clear(area);
  if (step.far) {
    await command("tickingarea remove look");
    await Bun.sleep(1000);
  }
}
const areas = await command("tickingarea list all-dimensions");

if (first) {
  writeFileSync(record, JSON.stringify({ name, done }));
  console.log(`${STEPS.length} steps recorded, ${placed} blocks`);
} else {
  const before = JSON.parse(readFileSync(record, "utf8")) as {
    name: string;
    done: Record<string, Done>;
  };
  let wrong = 0;
  for (const [what, b] of Object.entries(done)) {
    const a = before.done[what]!;
    try {
      assert.deepEqual(b.result, a.result, `${what}: result`);
      assert.deepEqual(b.blocks, a.blocks, `${what}: blocks`);
    } catch (error) {
      wrong++;
      console.log(
        `MISMATCH ${what}: ${(error as Error).message.slice(0, 1500)}`
      );
    }
  }
  console.log(
    `${STEPS.length} steps and ${placed} blocks compared with those of ${before.name}: ${wrong} mismatches`
  );
  if (wrong) process.exitCode = 1;
}
for (const line of odd) console.log(`UNEXPECTED ${line}`);
if (odd.length) process.exitCode = 1;
console.log(`ticking areas: ${areas.message}`);
console.log(`milliseconds: ${times.join(", ")}`);
process.exit();
