/**
 * Times the voxel renderer in Blood and in TypeScript under Bun, on the scenes
 * of `tests/render-performance.ts` and a mixed one, and checks that both make
 * the same pictures.
 *
 *     bun experiments/blood-bridge/parity/render-speed.ts [--rounds=15] [--warmup=8]
 *
 * "draw" is everything up to the framebuffer, "encode" is the PNG, and "both"
 * is timed on its own, all on one thread. "tasks" is both with one Blood task
 * per view, which TypeScript has no counterpart for within one call.
 */

import { Canvas } from "../../../src/utils/render/canvas.js";
import { renderVoxelViews } from "../../../src/utils/render/views.js";
import type { VoxelView } from "../../../src/utils/render/views.js";
import { decodePng, option, Output, Script, withDriver } from "./harness.js";
import type { PackedScene } from "./harness.js";

const ROUNDS = option("rounds", 15);
const WARMUP = option("warmup", 8);

function solid(): PackedScene["packed"] {
  return {
    indices: new Uint16Array(32768).fill(1),
    palette: [{ block: "minecraft:stone", states: {} }],
  };
}

/** Hills with a lake, trees, plants and a glass house: 64x32x64. */
function mixed(): PackedScene["packed"] {
  const names = [
    "air",
    "stone",
    "dirt",
    "grass_block",
    "water",
    "oak_log",
    "oak_leaves",
    "short_grass",
    "glass",
    "oak_planks",
    "oak_slab",
    "oak_fence",
    "sand",
  ];
  const id = (name: string) => names.indexOf(name) + 1;
  const indices = new Uint16Array(64 * 32 * 64);
  for (let z = 0; z < 64; z++)
    for (let x = 0; x < 64; x++) {
      const hill = 9 + 5 * Math.sin(x / 9) + 4 * Math.cos(z / 7);
      const ground = Math.floor(hill);
      const tree = x % 11 === 5 && z % 13 === 6 && ground > 8;
      const inHouse = x >= 40 && x < 52 && z >= 40 && z < 50;
      const wall = x === 40 || x === 51 || z === 40 || z === 49;
      for (let y = 0; y < 32; y++) {
        let name = "air";
        if (y < ground - 3) name = "stone";
        else if (y < ground) name = ground < 8 ? "sand" : "dirt";
        else if (y === ground) name = ground < 8 ? "sand" : "grass_block";
        else if (y <= 7) name = "water";
        else if (y === ground + 1 && (x * 5 + z * 3) % 7 === 0)
          name = "short_grass";
        if (tree && y > ground && y < ground + 6) name = "oak_log";
        const [tx, tz] = [Math.abs((x % 11) - 5), Math.abs((z % 13) - 6)];
        if (name === "air" && tx < 3 && tz < 3 && y > 15 && y < 20)
          name = "oak_leaves";
        if (inHouse && y > 14 && y < 22)
          name = !wall ? "air" : x % 3 ? "glass" : "oak_planks";
        if (inHouse && y === 22) name = "oak_slab";
        if (inHouse && y === 23 && wall) name = "oak_fence";
        indices[x + 64 * (z + 64 * y)] = id(name);
      }
    }
  const palette = names.map((n) => ({ block: `minecraft:${n}`, states: {} }));
  return { indices, palette };
}

const ONE = ["iso"] as const;
const FOUR = ["iso_ne", "iso_nw", "iso_se", "iso_sw"] as const;
const origin = { x: 0, y: 0, z: 0 };
const scenes: { name: string; scene: PackedScene }[] = [];
for (const views of [ONE, FOUR] as (readonly VoxelView[])[]) {
  const suffix = `${views.length} view${views.length > 1 ? "s" : ""}`;
  scenes.push(
    {
      name: `solid 32x32x32, ${suffix}`,
      scene: { origin, size: [32, 32, 32], packed: solid(), views },
    },
    {
      name: `mixed 64x32x64, ${suffix}`,
      scene: { origin, size: [64, 32, 64], packed: mixed(), views },
    }
  );
}

scenes.push({
  name: "mixed 64x32x64, plan and two faces",
  scene: {
    origin,
    size: [64, 32, 64],
    packed: mixed(),
    views: ["top", "north", "east"],
  },
});

const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

function time(work: () => unknown): number {
  const times: number[] = [];
  for (let i = 0; i < WARMUP + ROUNDS; i++) {
    const start = performance.now();
    work();
    if (i >= WARMUP) times.push(performance.now() - start);
  }
  return median(times);
}

/** Draws without encoding, and hands over the canvases. */
function draw(scene: PackedScene): Canvas[] {
  const canvases: Canvas[] = [];
  const original = Object.getOwnPropertyDescriptor(Canvas.prototype, "toPng")!;
  Object.defineProperty(Canvas.prototype, "toPng", {
    ...original,
    value(this: Canvas) {
      canvases.push(this);
      return new Uint8Array();
    },
  });
  try {
    renderVoxelViews(scene);
  } finally {
    Object.defineProperty(Canvas.prototype, "toPng", original);
  }
  return canvases;
}

const COLUMNS = ["draw", "encode", "both"] as const;
const typescript = scenes.map(({ scene }) => {
  const canvases = draw(scene);
  return [
    time(() => draw(scene)),
    time(() => canvases.map((c) => c.toPng())),
    time(() => renderVoxelViews(scene)),
  ];
});

// `--dump=FILE` keeps the input for profiling the driver by hand.
const script = new Script().count(WARMUP).count(ROUNDS);
for (const { scene } of scenes) script.voxels(scene);
const dump = process.argv.find((a) => a.startsWith("--dump="))?.slice(7);
if (dump) await Bun.write(dump, script.bytes());

await withDriver(
  "bridge.parity.speed.main",
  ["foundation", "views", "speed"],
  async (run) => {
    const out = new Output(await run(script.bytes()));
    for (const [i, { name, scene }] of scenes.entries()) {
      const want = renderVoxelViews(scene);
      if (out.count() !== want.length) throw new Error("wrong picture count");
      for (const image of want) {
        const title = out.text();
        const [width, height] = [out.num(), out.num()];
        const same =
          title === image.title &&
          width === image.width &&
          height === image.height &&
          Buffer.compare(
            decodePng(out.blob()).pixels,
            decodePng(image.png).pixels
          ) === 0;
        if (!same) throw new Error(`${name}: the pictures differ`);
      }
      const samples = () =>
        median(Array.from({ length: out.count() }, () => out.count() / 1e6));
      console.log(name);
      for (const [k, column] of COLUMNS.entries()) {
        const [ts, blood] = [typescript[i]![k]!, samples()];
        console.log(
          `  ${column.padEnd(7)} TypeScript ${ts.toFixed(2).padStart(7)} ms   Blood ${blood.toFixed(2).padStart(7)} ms   ${(ts / blood).toFixed(1)}x`
        );
      }
      const tasks = samples();
      const fast = samples();
      const kilobytes = (n: number) => `${Math.round(n / 1024)} KiB`;
      const original = want.reduce((n, { png }) => n + png.length, 0);
      const [normal, larger] = [out.count(), out.count()];
      console.log(
        `  level 3 encode                  Blood ${fast.toFixed(2).padStart(7)} ms`
      );
      console.log(
        `  files   TypeScript ${kilobytes(original)}, Blood ${kilobytes(normal)}, at level 3 ${kilobytes(larger)}`
      );
      if (scene.views.length > 1)
        console.log(
          `  tasks                           Blood ${tasks.toFixed(2).padStart(7)} ms`
        );
    }
    out.finish();
  }
);
