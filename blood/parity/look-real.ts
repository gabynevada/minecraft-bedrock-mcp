/**
 * Takes the same pictures through each bridge on a real server. See real.sh.
 *
 * The first bridge records its pictures and every later one must match them, pixel for pixel.
 * Pictures stay in $LOOK_DIR, or a folder in the system's temporary directory.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { MinecraftClient } from "../../src/client/minecraft-client.js";

const [url, token, name] = process.argv.slice(2);
assert(url && token && name);
const dir = process.env["LOOK_DIR"] ?? join(tmpdir(), "blood-parity-look");
mkdirSync(dir, { recursive: true });
const client = new MinecraftClient({ url, token });
await client.connect();
const command = (text: string) =>
  client.sdk.callTool({
    name: "execute_command",
    arguments: { command: text },
  });

const first = !existsSync(join(dir, "owner.txt"));
if (first) {
  writeFileSync(join(dir, "owner.txt"), name);
  for (const step of [
    "gamerule domobspawning false",
    // Grass under a block would turn to dirt between two runs.
    "gamerule randomtickspeed 0",
    "tickingarea add -64 -64 -64 80 -20 80 look true",
  ])
    await command(step);
  await Bun.sleep(3000);
  for (const step of [
    "kill @e[type=!player]",
    // A small house with windows, a door and a gabled roof.
    "fill 4 -60 4 14 -55 12 oak_planks hollow",
    "fill 4 -61 4 14 -61 12 cobblestone",
    "fill 4 -60 4 4 -55 4 oak_log",
    "fill 14 -60 4 14 -55 4 oak_log",
    "fill 4 -60 12 4 -55 12 oak_log",
    "fill 14 -60 12 14 -55 12 oak_log",
    "fill 6 -58 4 7 -57 4 glass",
    "fill 11 -58 4 12 -57 4 glass",
    "fill 9 -60 4 9 -59 4 air",
    "setblock 9 -57 8 glowstone",
    "fill 8 -60 9 10 -60 10 red_wool",
    ...[0, 1, 2, 3, 4].flatMap((i) => [
      `fill 3 ${-54 + i} ${3 + i} 15 ${-54 + i} ${3 + i} dark_oak_planks`,
      `fill 3 ${-54 + i} ${13 - i} 15 ${-54 + i} ${13 - i} dark_oak_planks`,
    ]),
    // A pond, a tree whose leaves cannot decay, and a flower bed.
    "fill -8 -61 -2 -3 -61 4 water",
    "fill 20 -60 0 20 -56 0 oak_log",
    'fill 18 -56 -2 22 -54 2 oak_leaves ["persistent_bit"=true]',
    'fill 19 -53 -1 21 -53 1 oak_leaves ["persistent_bit"=true]',
    "fill 5 -60 2 7 -60 2 red_flower",
    "fill 9 -61 -8 9 -61 3 grass_path",
    // Entities that stay where they are.
    'summon armor_stand "Guard" 7.5 -60 1.5',
    "summon armor_stand 11.5 -60 1.5",
    "summon armor_stand 12.5 -60 9.5",
    "summon boat -11.5 -60 6.5",
    "summon minecart 2.5 -60 -4.5",
  ])
    await command(step);
}

/** Pictures of the scan tool, drawn from the blocks themselves. */
const house = { min: { x: -9, y: -61, z: -6 }, max: { x: 23, y: -50, z: 15 } };
const scans: Record<string, Record<string, unknown>> = {
  corners: { views: ["iso_ne", "iso_sw"] },
  inside: { views: ["iso_nw", "top"], cut_y: -58 },
  walls: { views: ["north", "east"] },
};

const shots: Record<string, Record<string, unknown>> = {
  front: {
    x: -1.5,
    y: -56,
    z: -9.5,
    look_at_x: 9,
    look_at_y: -57,
    look_at_z: 8,
    quality: "high",
  },
  window: {
    x: 6.9,
    y: -57.4,
    z: 1.2,
    look_at_x: 9,
    look_at_y: -59,
    look_at_z: 10,
  },
  above: {
    x: 26,
    y: -44,
    z: -14,
    yaw: 45,
    pitch: 38,
    distance: 96,
    quality: "high",
  },
  low: {
    x: 9.5,
    y: -58.4,
    z: -7.5,
    yaw: 0,
    pitch: 0,
    quality: "low",
    fov: 100,
  },
};

function pixels(png: Buffer): Buffer {
  const width = png.readUInt32BE(16);
  const data: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT")
      data.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const row = width * 3 + 1;
  const out = Buffer.from(raw);
  for (let i = 0; i < out.length; i++)
    if (i % row > 3) out[i] = out[i]! + out[i - 3]!;
  return out;
}

/** What must be the same: everything but times and snapshots. */
function settle(message: string, data: Record<string, unknown>): string {
  const {
    capture: _capture,
    snapshot_id: _id,
    expires_at: _expires,
    ...rest
  } = data;
  return JSON.stringify([
    message
      .replace(/Snapshot: [\w-]+\. /, "")
      .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME"),
    Object.fromEntries(
      Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1))
    ),
  ]);
}

const calls = [
  ...Object.entries(shots).map(([shot, args]) => ({
    shot,
    tool: "look",
    args,
  })),
  ...Object.entries(scans).map(([shot, render]) => ({
    shot,
    tool: "scan",
    args: { action: "inspect", bounds: house, render },
  })),
];
let wrong = 0;
for (const { shot, tool, args } of calls) {
  const times: number[] = [];
  let result;
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    result = await client.sdk.callTool({ name: tool, arguments: args });
    times.push(performance.now() - start);
  }
  const body = result!.structuredContent as {
    success: boolean;
    message: string;
    data: Record<string, unknown>;
  };
  assert(body?.success, JSON.stringify(result!.content).slice(0, 400));
  const facts = settle(body.message, body.data);
  const images: Buffer[] = (
    result!.content as { type: string; data?: string }[]
  )
    .filter((part) => part.type === "image")
    .map((part) => Buffer.from(part.data!, "base64"));
  assert(images.length);
  const file = join(dir, `${shot}.json`);
  const speed = `${times.map((t) => t.toFixed(0)).join(", ")} ms`;
  images.forEach((png, i) =>
    writeFileSync(
      join(dir, `${shot}${i || ""}-${first ? "first" : name}.png`),
      png
    )
  );
  if (first) {
    writeFileSync(file, facts);
    console.log(`${shot}: recorded, ${speed}`);
    continue;
  }
  let off = 0;
  images.forEach((png, i) => {
    const a = pixels(readFileSync(join(dir, `${shot}${i || ""}-first.png`)));
    const b = pixels(png);
    if (a.length !== b.length) off = Infinity;
    for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) off++;
  });
  const same = facts === readFileSync(file, "utf8");
  if (off || !same) wrong++;
  console.log(
    `${shot}: ${images.length} pictures, ${off} bytes differ, text ${same ? "matches" : `differs\n  first ${readFileSync(file, "utf8")}\n  ${name} ${facts}`}, ${speed}`
  );
}
process.exit(wrong ? 1 : 0);
