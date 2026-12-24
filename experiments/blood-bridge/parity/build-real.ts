/**
 * Builds every shape on real Minecraft with each bridge. Run it through real.sh:
 *
 *   parity/real.sh parity/build-real.ts blood=/tmp/blood-bridge ts=../../dist/bedrock-mcp
 *
 * The first bridge records its results, every block it placed and a `scan` of
 * each shape. Every later one builds in the same places, once they are cleared,
 * and must match. BUILD_PICTURE=file.png keeps a picture of a row of shapes.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";

const [url, token, name] = process.argv.slice(2);
const shared = process.env["PARITY_DIR"];
assert(url && token && name && shared, "Run this through real.sh");
const record = join(shared, "build-real.json");
const picture = process.env["BUILD_PICTURE"];
const client = new MinecraftClient({ url, token });
await client.connect();

type Point = [x: number, y: number, z: number];
interface Result {
  success: boolean;
  message: string;
  data?: Record<string, unknown>;
}
async function call(tool: string, args: Record<string, unknown>) {
  const result = await client.sdk.callTool({ name: tool, arguments: args });
  return {
    ...(result.structuredContent as unknown as Result),
    content: result.content as { type: string; data?: string }[],
  };
}
const command = (text: string) => call("execute_command", { command: text });

/** One build, and the box that holds it. */
interface Site {
  what: string;
  shape: string;
  params: Record<string, unknown>;
  low: Point;
  high: Point;
  /** What to expect, when it is not a complete build. */
  fails?: boolean;
  /** Set when a failed build leaves blocks behind. */
  partly?: boolean;
}

const FLOOR = -60;
function around(
  shape: string,
  [x, y, z]: Point,
  reach: number | Point,
  params: Record<string, unknown>,
  what = shape
): Site {
  const [dx, dy, dz] =
    typeof reach === "number" ? [reach, reach, reach] : reach;
  return {
    what,
    shape,
    params: { centerX: x, centerY: y, centerZ: z, ...params },
    low: [x - dx, Math.max(FLOOR, y - dy), z - dz],
    high: [x + dx, y + dy, z + dz],
  };
}

/** One of every shape, in a row, small enough to send as one task or a few. */
const row: Site[] = [
  {
    what: "cube",
    shape: "cube",
    params: {
      x1: 2,
      y1: FLOOR,
      z1: 6,
      x2: 9,
      y2: FLOOR + 6,
      z2: 13,
      hollow: true,
      material: "orange_wool",
    },
    low: [1, FLOOR, 5],
    high: [10, FLOOR + 8, 14],
  },
  around("sphere", [19, FLOOR + 5, 10], 6, {
    radius: 5,
    material: "light_blue_wool",
  }),
  around("cylinder", [32, FLOOR, 10], 9, {
    radius: 4,
    height: 9,
    hollow: true,
    material: "red_wool",
  }),
  around("ellipsoid", [46, FLOOR + 4, 10], 8, {
    radiusX: 7,
    radiusY: 4,
    radiusZ: 5,
    material: "lime_wool",
  }),
  around("torus", [63, FLOOR + 2, 10], 9, {
    majorRadius: 6,
    minorRadius: 2,
    material: "pink_wool",
  }),
  around("helix", [77, FLOOR, 10], [4, 13, 4], {
    radius: 4,
    height: 12,
    turns: 2.5,
    material: "yellow_wool",
  }),
  around("paraboloid", [90, FLOOR, 10], 9, {
    radius: 6,
    height: 8,
    material: "purple_wool",
  }),
  around("hyperboloid", [105, FLOOR, 10], [6, 14, 6], {
    baseRadius: 5,
    waistRadius: 2,
    height: 14,
    material: "white_wool",
  }),
  {
    what: "bezier",
    shape: "bezier",
    params: {
      startX: 2,
      startY: FLOOR + 1,
      startZ: 24,
      endX: 108,
      endY: FLOOR + 1,
      endZ: 24,
      controlPoints: [
        { x: 30, y: FLOOR + 40, z: 24 },
        { x: 80, y: FLOOR + 40, z: 24 },
      ],
      material: "gold_block",
    },
    low: [1, FLOOR, 24],
    high: [109, FLOOR + 32, 24],
  },
  {
    what: "line",
    shape: "line",
    params: {
      x1: 14,
      y1: FLOOR,
      z1: 20,
      x2: 96,
      y2: FLOOR + 14,
      z2: 20,
      material: "diamond_block",
    },
    low: [13, FLOOR, 20],
    high: [97, FLOOR + 15, 20],
  },
];

/** Bigger ones, odd ones, and some where no chunk is loaded. */
const others: Site[] = [
  around(
    "sphere",
    [24, FLOOR + 14, 52],
    13,
    { radius: 12, hollow: true, material: "glass" },
    "sphere in several tasks"
  ),
  around(
    "sphere",
    [50, FLOOR + 6, 52],
    7,
    { radius: 5, direction: "+x", material: "stone" },
    "sphere, turned"
  ),
  around(
    "sphere",
    [66, FLOOR + 5, 52],
    5,
    { radius: 2.5, material: "stone" },
    "sphere between two sizes"
  ),
  around(
    "hyperboloid",
    [80, FLOOR, 52],
    [6, 10, 6],
    { baseRadius: 5, waistRadius: 2, height: 9 },
    "hyperboloid of odd height"
  ),
  around(
    "torus",
    [5, FLOOR + 8, 70],
    [3, 9, 9],
    { majorRadius: 6, minorRadius: 2, axis: "x" },
    "torus, upright"
  ),
  around(
    "helix",
    [30, FLOOR + 12, 72],
    [5, 13, 5],
    {
      radius: 4,
      height: 12,
      turns: 2,
      direction: "negative",
      clockwise: false,
    },
    "helix, down and to the left"
  ),
  around(
    "paraboloid",
    [44, FLOOR + 6, 72],
    [7, 6, 6],
    { radius: 5, height: 6, axis: "x", direction: "negative" },
    "paraboloid on its side"
  ),
  around(
    "hyperboloid",
    [80, FLOOR + 6, 70],
    [11, 7, 7],
    { baseRadius: 5, waistRadius: 2, height: 10, axis: "x" },
    "hyperboloid on its side"
  ),
  around(
    "paraboloid",
    [106, FLOOR, 70],
    6,
    { radius: 4, height: 1 },
    "paraboloid of one layer"
  ),
  // Both bridges accept a height of 320, one more than the highest block. The
  // pack refuses that layer, after the lower ones were placed.
  {
    what: "paraboloid through the top of the world",
    shape: "paraboloid",
    params: {
      centerX: 66,
      centerY: 317,
      centerZ: 20,
      radius: 3,
      height: 4,
      direction: "negative",
    },
    low: [62, 316, 16],
    high: [70, 319, 24],
    fails: true,
    partly: true,
  },
  around(
    "cylinder",
    [100, FLOOR + 8, 44],
    [7, 7, 17],
    { radius: 6, height: 17, axis: "z", hollow: true, material: "oak_planks" },
    "cylinder on its side"
  ),
  around(
    "torus",
    [3000, 100, 3000],
    9,
    { majorRadius: 6, minorRadius: 2 },
    "far torus"
  ),
  around(
    "sphere",
    [3400, 100, 3000],
    13,
    { radius: 12, hollow: true },
    "far sphere in several tasks"
  ),
  around(
    "ellipsoid",
    [-3000, 60, 3000],
    [21, 7, 13],
    { radiusX: 20, radiusY: 6, radiusZ: 12, material: "sandstone" },
    "far ellipsoid"
  ),
  {
    ...around(
      "sphere",
      [66, FLOOR + 5, 66],
      3,
      {
        radius: 2,
        material: "no_such_block",
      },
      "unknown block"
    ),
    fails: true,
  },
];

const SLICE = 200;
const text = (from: Point, to: Point) => `${from.join(" ")} ${to.join(" ")}`;

/** Lists every block of a box but air. The slices keep each answer under the 32 KB
 * above which the TypeScript bridge hands out a resource instead. */
async function blocksOf({ low, high }: Site): Promise<string[]> {
  const cells: { x: number; y: number; z: number }[] = [];
  for (let y = low[1]; y <= high[1]; y++)
    for (let z = low[2]; z <= high[2]; z++)
      for (let x = low[0]; x <= high[0]; x++) cells.push({ x, y, z });
  const slices: Promise<Result>[] = [];
  const found: string[] = [];
  for (let i = 0; i < cells.length; i += SLICE) {
    slices.push(
      call("block_query", {
        op: "get_many",
        locations: cells.slice(i, i + SLICE),
      })
    );
    if (slices.length < 8 && i + SLICE < cells.length) continue;
    for (const slice of await Promise.all(slices.splice(0))) {
      assert(slice.success, slice.message);
      for (const b of slice.data!["blocks"] as Record<string, unknown>[])
        if (b["block"] !== "minecraft:air") found.push(JSON.stringify(b));
    }
  }
  return found;
}

/** A scan without its times and without the TypeScript bridge's snapshot. */
function comparableScan({ message, data }: Result): unknown {
  const { snapshot_id: _id, expires_at: _at, capture: _when, ...rest } = data!;
  return [
    message
      .replace(/Snapshot: [\w-]+\. /, "")
      .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME"),
    rest,
  ];
}

const first = !existsSync(record);
if (first) {
  for (const step of [
    "gamerule domobspawning false",
    "gamerule dodaylightcycle false",
    "gamerule randomtickspeed 0",
    "time set noon",
    "tickingarea add 0 -64 -32 127 -20 79 parity true",
  ])
    await command(step);
  await Bun.sleep(3000);
  await command("kill @e[type=!player]");
}

interface Built {
  result: Result;
  blocks: string[];
  scan: unknown;
}
const built: Record<string, Built> = {};
const times: string[] = [];
let placed = 0;

async function clear({ low, high }: Site): Promise<void> {
  // One layer at a time, because a command fills at most 32768 blocks.
  for (let y = low[1]; y <= high[1]; y += 8)
    await command(
      `fill ${text([low[0], y, low[2]], [high[0], Math.min(y + 7, high[1]), high[2]])} air`
    );
}

for (const site of [...row, ...others]) {
  const far = Math.abs(site.low[0]) > 1000;
  if (!far) await clear(site);
  const args = { shape: site.shape, params: site.params };
  const started = performance.now();
  const { content: _content, ...result } = await call("build_shape", args);
  times.push(`${site.what} ${(performance.now() - started).toFixed(0)}`);
  assert.equal(result.success, !site.fails, `${site.what}: ${result.message}`);
  if (far) {
    // Nothing is loaded there by itself, so hold it while looking.
    const at = `${text(site.low, site.high)} look`;
    await command(`tickingarea add ${at} true`);
    await Bun.sleep(1500);
  }
  const blocks = await blocksOf(site);
  const scanned = await call("scan", {
    action: "inspect",
    bounds: {
      min: { x: site.low[0], y: site.low[1], z: site.low[2] },
      max: { x: site.high[0], y: site.high[1], z: site.high[2] },
    },
    render: { format: "text" },
  });
  assert(scanned.success, `${site.what}: ${scanned.message.slice(0, 300)}`);
  const { content: _images, ...scan } = scanned;
  built[site.what] = { result, blocks, scan: comparableScan(scan) };
  if (site.fails) assert.equal(blocks.length > 0, !!site.partly, site.what);
  else {
    const whole = result.data!["requestedBlocks"] as number;
    assert.equal(blocks.length, whole, `${site.what}: not every block stands`);
  }
  placed += blocks.length;
  if (far) {
    // The next bridge has to find it as this one did.
    await clear(site);
    await command("tickingarea remove look");
    await Bun.sleep(1000);
  }
}
const areas = await command("tickingarea list all-dimensions");

if (first) {
  writeFileSync(record, JSON.stringify({ name, built }));
  console.log(`${Object.keys(built).length} builds recorded, ${placed} blocks`);
} else {
  const before = JSON.parse(readFileSync(record, "utf8")) as {
    name: string;
    built: Record<string, Built>;
  };
  for (const [what, b] of Object.entries(built)) {
    const a = before.built[what]!;
    assert.deepEqual(b.result, a.result, `${what}: result`);
    assert.deepEqual(b.blocks, a.blocks, `${what}: blocks`);
    assert.deepEqual(b.scan, a.scan, `${what}: scan`);
  }
  console.log(
    `${Object.keys(built).length} builds and ${placed} blocks equal to those of ${before.name}`
  );
}
console.log(`ticking areas: ${areas.message}`);
console.log(`milliseconds: ${times.join(", ")}`);

if (picture && first) {
  const shot = await call("look", {
    x: 55,
    y: FLOOR + 26,
    z: -42,
    look_at_x: 55,
    look_at_y: FLOOR + 9,
    look_at_z: 14,
    fov: 92,
    distance: 128,
    quality: "high",
  });
  const image = shot.content.find((part) => part.type === "image");
  assert(image?.data, shot.message);
  writeFileSync(picture, Buffer.from(image.data, "base64"));
}
process.exit(0);
