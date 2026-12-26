/**
 * Compares the Blood first-person view with the TypeScript original, and times both.
 *
 *     bun blood/parity/first-person.ts [--seed=1] [--scenes=120]
 *
 * Rays come from a small voxel world, so blocks, faces and distances are realistic.
 * Exits 1 when anything differs.
 */
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, inflateSync } from "node:zlib";
import {
  cameraBasis,
  renderFirstPerson,
  type FirstPersonInput,
  type Vec3,
} from "../../src/utils/render/first-person.js";
import { buildCommand } from "./harness.js";
import type { SceneEntity } from "../../src/utils/render/views.js";

const PROJECT = join(import.meta.dir, "..");
const option = (name: string, fallback: number) => {
  const found = process.argv.find((a) => a.startsWith(`--${name}=`));
  return found ? Number(found.slice(name.length + 3)) : fallback;
};

let state = option("seed", 1) >>> 0;
function random(): number {
  // mulberry32
  state = (state + 0x6d2b79f5) >>> 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (a: number, b: number) => a + random() * (b - a);
const pick = <T>(list: readonly T[]) =>
  list[Math.floor(random() * list.length)]!;

const BLOCKS = [
  "minecraft:stone",
  "minecraft:grass_block",
  "minecraft:oak_planks",
  "minecraft:oak_log",
  "minecraft:gold_block",
  "minecraft:water",
  "minecraft:red_wool",
  "minecraft:oak_door",
  "minecraft:made_up_block",
  "minecraft:snow_layer",
  "other:thing",
];

/** The block at a cell: ground, scattered pillars and a glass wall. */
function blockAt(salt: number, x: number, y: number, z: number): string | null {
  if (y < 0) return y === -1 ? "minecraft:grass_block" : "minecraft:stone";
  const h = Math.imul(x * 374761393 + z * 668265263 + salt, 1274126177) >>> 0;
  if (h % 11 === 0 && y < 1 + (h % 7))
    return BLOCKS[(h >>> 8) % BLOCKS.length]!;
  if (z === 6 && y < 4 && x % 9 !== 0) return "minecraft:glass";
  return null;
}

/** Casts one ray the way the behavior pack does, continuing through glass. */
function cast(salt: number, eye: Vec3, dir: Vec3, range: number) {
  const o = [eye.x, eye.y, eye.z];
  const d = [dir.x, dir.y, dir.z];
  const cell = o.map(Math.floor);
  const step = d.map(Math.sign);
  const next = d.map((v, i) =>
    v === 0 ? Infinity : ((v > 0 ? cell[i]! + 1 : cell[i]!) - o[i]!) / v
  );
  let glass = 0;
  for (;;) {
    const axis =
      next[0]! <= next[1]! && next[0]! <= next[2]!
        ? 0
        : next[1]! <= next[2]!
          ? 1
          : 2;
    const t = next[axis]!;
    if (t > range) return { glass, hit: null };
    cell[axis]! += step[axis]!;
    next[axis]! += Math.abs(1 / d[axis]!);
    const block = blockAt(salt, cell[0]!, cell[1]!, cell[2]!);
    if (block === "minecraft:glass") glass = 8;
    else if (block) {
      const up = step[axis]! < 0;
      const face =
        axis === 0 ? (up ? 4 : 5) : axis === 1 ? (up ? 0 : 1) : up ? 3 : 2;
      return { glass, hit: { block, face, cell, distance: t } };
    }
  }
}

const TYPES =
  "player zombie skeleton creeper cow sheep pig chicken villager_v2 iron_golem spider horse item arrow bat boat wolf enderman slime made_up".split(
    " "
  );
const GEAR = [
  "minecraft:diamond_helmet",
  "minecraft:iron_chestplate",
  "minecraft:golden_leggings",
  "minecraft:leather_boots",
  "minecraft:diamond_sword",
  "minecraft:shield",
  "minecraft:stone",
];
/** Up to a dozen entities around the camera, some of them behind it. */
function crowd(eye: Vec3): SceneEntity[] {
  const count = random() < 0.25 ? 0 : Math.ceil(random() * 12);
  return Array.from({ length: count }, (_, i) => {
    const reach = pick([1, 4, 12, 40]);
    const slot = () => (random() < 0.4 ? pick(GEAR) : undefined);
    return JSON.parse(
      JSON.stringify({
        id: `e${i}`,
        typeId: `${random() < 0.95 ? "minecraft" : "other"}:${pick(TYPES)}`,
        x: eye.x + between(-reach, reach),
        y: eye.y + between(-3, 1),
        z: eye.z + between(-reach, reach),
        name: random() < 0.3 ? pick(["Ann Lee", "Zed", "Ünï"]) : undefined,
        visual:
          random() < 0.8
            ? {
                yaw: random() < 0.8 ? between(-360, 360) : undefined,
                width: random() < 0.5 ? between(0.2, 3) : undefined,
                height: random() < 0.5 ? between(0.2, 4) : undefined,
                baby: random() < 0.2 ? true : undefined,
                color: random() < 0.4 ? Math.floor(random() * 17) : undefined,
                variant: random() < 0.3 ? Math.floor(random() * 6) : undefined,
                sheared: random() < 0.2 ? true : undefined,
                equipment:
                  random() < 0.5
                    ? {
                        head: slot(),
                        chest: slot(),
                        legs: slot(),
                        feet: slot(),
                        mainhand: slot(),
                        offhand: slot(),
                      }
                    : undefined,
              }
            : undefined,
      })
    ) as SceneEntity;
  });
}

function scene(width: number, height: number, maxW: number): FirstPersonInput {
  const salt = Math.floor(random() * 1e6);
  const far = random() < 0.2 ? Math.floor(between(-2e7, 2e7)) : 0;
  const eye = {
    x: between(-20, 20),
    y: between(0.4, 9),
    z: between(-20, 20),
  };
  const yaw = pick([0, 90, 180, -90, between(-180, 180), between(-900, 900)]);
  const pitch = pick([0, 89, -89, between(-89, 89), between(-30, 30)]);
  const maxDistance = pick([8, 16, 64, 128, between(8, 128)]);
  const tanX = Math.tan((between(30, 120) / 2) * (Math.PI / 180));
  const tanY = (tanX * height) / width;
  const basis = cameraBasis(yaw, pitch);
  const palette: string[] = [];
  const rays: number[] = [];
  for (let j = 0; j < height; j++)
    for (let i = 0; i < width; i++) {
      const sx = ((2 * (i + 0.5)) / width - 1) * tanX;
      const sy = (1 - (2 * (j + 0.5)) / height) * tanY;
      const axis = (k: "x" | "y" | "z") =>
        basis.forward[k] + sx * basis.right[k] + sy * basis.up[k];
      const length = Math.hypot(axis("x"), axis("y"), axis("z"));
      const dir = {
        x: axis("x") / length,
        y: axis("y") / length,
        z: axis("z") / length,
      };
      const { glass, hit } = cast(salt, eye, dir, maxDistance);
      if (!hit) {
        rays.push(0, glass, 0, 0, 0, 0);
        continue;
      }
      let slot = palette.indexOf(hit.block);
      if (slot < 0) slot = palette.push(hit.block) - 1;
      rays.push(
        slot + 1,
        hit.face + glass,
        hit.cell[0]! + far,
        hit.cell[1]!,
        hit.cell[2]! - far,
        Math.round(hit.distance * 10)
      );
    }
  const place = { x: eye.x + far, y: eye.y, z: eye.z - far };
  return {
    eye: place,
    entities: crowd(place),
    yaw,
    pitch,
    tanX,
    tanY,
    maxDistance,
    maxW,
    relative: random() < 0.15,
    title: "FIRST-PERSON  FACING NW  LOOKING DOWN 12",
    frame: { width, height, palette, rays },
  };
}

function pixels(png: Uint8Array): Buffer {
  const file = Buffer.from(png);
  const width = file.readUInt32BE(16);
  const height = file.readUInt32BE(20);
  const data: Buffer[] = [];
  for (let at = 8; at < file.length;) {
    const length = file.readUInt32BE(at);
    const body = file.subarray(at + 4, at + 8 + length);
    if (crc32(body) !== file.readUInt32BE(at + 8 + length))
      throw new Error("bad CRC");
    if (body.toString("latin1", 0, 4) === "IDAT") data.push(body.subarray(4));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 3;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++)
    for (let i = 0; i < stride; i++)
      out[y * stride + i] =
        raw[y * (stride + 1) + 1 + i]! +
        (i >= 3 ? out[y * stride + i - 3]! : 0);
  return out;
}

const SPEED = [
  [96, 54],
  [160, 90],
  [240, 135],
] as const;
const REPEATS = 25;
const count = option("scenes", 120);
const inputs = [
  ...SPEED.map(([w, h]) => scene(w, h, 960)),
  ...Array.from({ length: count }, () =>
    random() < 0.15
      ? scene(Math.ceil(between(1, 30)), Math.ceil(between(1, 30)), 200)
      : scene(...(pick(SPEED) as readonly [number, number]), pick([576, 960]))
  ),
];

const dir = mkdtempSync(join(tmpdir(), "blood-first-person-"));
let lines: string[];
try {
  for (const name of [
    "canvas",
    "png",
    "style",
    "entity",
    "trig",
    "scene",
    "first_person",
    "parity/first-person",
  ])
    copyFileSync(
      join(PROJECT, `${name}.blood`),
      join(dir, `${name === "parity/first-person" ? "driver" : name}.blood`)
    );
  writeFileSync(
    join(dir, "package.blood"),
    'Package {\n    name: "bridge"\n    entry: "bridge.parity.view.main"\n    toolchain: "0.0.23"\n}\n'
  );
  const build = Bun.spawnSync(buildCommand(dir), { cwd: dir });
  if (!build.success)
    throw new Error(build.stdout.toString() + build.stderr.toString());
  const request = inputs
    .map((s, i) =>
      JSON.stringify({
        eye: [s.eye.x, s.eye.y, s.eye.z],
        yaw: s.yaw,
        pitch: s.pitch,
        tan_x: s.tanX,
        tan_y: s.tanY,
        max_distance: s.maxDistance,
        max_width: s.maxW,
        relative: s.relative,
        title: s.title,
        ...s.frame,
        entities: JSON.stringify(
          (s.entities ?? []).map(({ x, y, z, name, ...rest }) => ({
            ...rest,
            nameTag: name,
            location: { x, y, z },
          }))
        ),
        repeat: i < SPEED.length ? REPEATS : 0,
      })
    )
    .join("\n");
  const child = Bun.spawnSync([join(dir, "driver")], {
    stdin: new TextEncoder().encode(request),
  });
  if (!child.success) throw new Error(child.stderr.toString());
  lines = child.stdout.toString().trim().split("\n");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const FACES = ["Up", "Down", "North", "South", "East", "West"];
const median = (list: number[]) =>
  list.toSorted((a, b) => a - b)[list.length >> 1]!;
let wrong = 0;
let compared = 0;
let differing = 0;
let entitiesSeen = 0;
inputs.forEach((input, index) => {
  const got = JSON.parse(lines[index]!) as {
    width: number;
    height: number;
    center: number[];
    blocks: string[];
    percents: number[];
    sky: number;
    nearest: number | null;
    png: string;
    times: number[];
    visible: number[];
    hidden: number[];
  };
  const want = renderFirstPerson(input);
  const c = want.center;
  const facts = (list: unknown[]) => JSON.stringify(list);
  const wantFacts = facts([
    want.image.width,
    want.image.height,
    c && [
      input.frame.palette.indexOf(c.block),
      FACES.indexOf(c.face),
      c.x,
      c.y,
      c.z,
      c.distance,
      c.throughGlass ? 1 : 0,
    ],
    want.blocks.map((b) => b.block),
    want.blocks.map((b) => b.pct),
    want.skyPct,
    want.nearest,
    ...[want.visible, want.hidden].map((list) =>
      list.flatMap((s) => [input.entities!.indexOf(s.entity), s.distance])
    ),
  ]);
  for (const list of [want.visible, want.hidden]) entitiesSeen += list.length;
  const gotFacts = facts([
    got.width,
    got.height,
    got.center.length ? got.center : null,
    got.blocks,
    got.percents,
    got.sky,
    got.nearest,
    got.visible,
    got.hidden,
  ]);
  const a = pixels(want.image.png);
  const b = pixels(Buffer.from(got.png, "base64"));
  compared += a.length / 3;
  let off = a.length === b.length ? 0 : Infinity;
  for (let i = 0; i < a.length && off < Infinity; i++) if (a[i] !== b[i]) off++;
  if (off || wantFacts !== gotFacts) {
    wrong++;
    differing += off;
    if (wrong <= 5)
      console.log(
        `scene ${index} (yaw ${input.yaw}, pitch ${input.pitch}): ${off} bytes differ\n  want ${wantFacts}\n  got  ${gotFacts}`
      );
  }
  if (got.times.length) {
    for (let i = 0; i < REPEATS; i++) renderFirstPerson(input);
    const times = got.times.map(() => {
      const start = performance.now();
      renderFirstPerson(input);
      return performance.now() - start;
    });
    console.log(
      `${input.frame.width}x${input.frame.height} rays: Blood ${median(got.times).toFixed(1)} ms, TypeScript ${median(times).toFixed(1)} ms`
    );
  }
});
console.log(
  `${inputs.length} views, ${compared} pixels, ${entitiesSeen} entities: ${wrong} views differ (${differing} bytes)`
);
process.exit(wrong ? 1 : 0);
