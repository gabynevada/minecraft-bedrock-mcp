/**
 * Times the analysis and the drawings of a scan in Blood and in TypeScript under Bun, and checks that
 * both say the same.
 *
 *     bun parity/survey-speed.ts [--rounds=25] [--warmup=25]
 *
 * No bridge and no game takes part, and everything runs on one thread. Times are medians after
 * warming up, from what was read to the text or the base64 of the picture that a result holds.
 */
import assert from "node:assert/strict";
import {
  analyzeSurvey,
  siteReadBounds,
  validateSite,
} from "../../../src/scan/analysis.js";
import type { PackedVolume } from "../../../src/scan/types.js";
import {
  type HeightmapColumn,
  renderHeightmap,
} from "../../../src/utils/render/heightmap-ascii.js";
import {
  renderTerrainViews,
  type TerrainView,
  toToolImages,
} from "../../../src/utils/render/views.js";
import { renderVolume } from "../../../src/utils/render/volume-ascii.js";
import { option, Output, Script, withDriver } from "./harness.js";

const ROUNDS = option("rounds", 25);
const WARMUP = option("warmup", 25);
/** Blood needs little time, so it can afford more rounds. */
const BLOOD_ROUNDS = 4;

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

const script = new Script();
const start = (kind: string) =>
  script
    .op(kind)
    .count(WARMUP * BLOOD_ROUNDS)
    .count(ROUNDS * BLOOD_ROUNDS);
/** For each scene its name, what TypeScript says, and how long each part took. */
const wanted: Array<{
  name: string;
  said: string[];
  times: [string, number][];
}> = [];

// --- Ground ------------------------------------------------------------------

const EDGE = 64;
const footprint = { width: 7, depth: 7, height: 6 };
function land(
  name: string,
  at: (x: number, z: number) => HeightmapColumn
): void {
  const columns = Array.from({ length: EDGE * EDGE }, (_, i) =>
    at(i % EDGE, Math.floor(i / EDGE))
  );
  const names = [
    ...new Set(
      columns.flatMap((c) => [c.blockName!, c.groundBlock ?? c.blockName!])
    ),
  ];
  const slot = (id: string | undefined) => (id ? names.indexOf(id) + 1 : 0);
  start("L")
    .num(EDGE, EDGE)
    .list(names, (id) => script.text(id));
  for (const c of columns)
    script.num(slot(c.blockName!), c.y!, slot(c.groundBlock), c.groundY ?? 0);
  script.num(footprint.width, footprint.depth, footprint.height);

  const box = { min: { x: 0, z: 0 }, max: { x: EDGE - 1, z: EDGE - 1 } };
  const count = columns.length;
  const survey = () => {
    const { candidates, sites } = analyzeSurvey(
      {
        kind: "surface",
        dimension: "minecraft:overworld",
        bounds: box,
        resolution: 1,
        coverage: {
          requested: count,
          observed: count,
          unknown: 0,
          complete: true,
        },
        capture: { startedAt: 0, completedAt: 0 },
        readCalls: 0,
        columns,
      },
      footprint
    );
    return JSON.stringify(candidates) + JSON.stringify(sites);
  };
  const bounds = { x: 0, z: 0, x2: EDGE - 1, z2: EDGE - 1 };
  const maps = () => {
    const { relief, material, legend } = renderHeightmap({ bounds, columns });
    return `${relief}\n${material}\n${legend}`;
  };
  const draw = (view: TerrainView) =>
    toToolImages(renderTerrainViews({ bounds, columns, views: [view] }));
  wanted.push({
    name,
    said: [survey(), maps()],
    times: [
      ["survey", time(survey)],
      ["text maps", time(maps)],
      ["map, drawn", time(() => draw("top"))],
      ["3D, drawn", time(() => draw("iso"))],
    ],
  });
}

const mc = (id: string) => `minecraft:${id}`;
const height = (x: number, z: number) =>
  66 + Math.floor(Math.sin(x / 9) * 4 + Math.cos(z / 7) * 3);
land("hills with trees, a lake and houses, 64x64", (x, z) => {
  const y = height(x, z);
  const house = x % 21 > 13 && z % 19 > 12;
  if (house) return { x, z, y: y + 5, blockName: mc("oak_planks") };
  if (x % 7 < 3 && z % 9 < 3)
    return {
      x,
      z,
      y: y + 4,
      blockName: mc("oak_leaves"),
      groundY: y,
      groundBlock: mc("dirt"),
    };
  if (y < 63)
    return {
      x,
      z,
      y: 63,
      blockName: mc("water"),
      groundY: y,
      groundBlock: mc("sand"),
    };
  return { x, z, y, blockName: mc("grass_block") };
});
land("a plain, 64x64", (x, z) => ({
  x,
  z,
  y: 64,
  blockName: mc("grass_block"),
}));
land("a checkerboard, 64x64", (x, z) => ({
  x,
  z,
  y: 64,
  blockName: mc((x + z) & 1 ? "stone" : "oak_planks"),
}));

// --- Volumes -----------------------------------------------------------------

function volume(
  name: string,
  [sx, sy, sz]: [number, number, number],
  at: (x: number, y: number, z: number) => string
): void {
  const ids: string[] = [];
  const indices = new Uint16Array(sx * sy * sz);
  for (let i = 0; i < indices.length; i++) {
    const id = mc(
      at(i % sx, Math.floor(i / (sx * sz)), Math.floor(i / sx) % sz)
    );
    let slot = ids.indexOf(id);
    if (slot < 0) slot = ids.push(id) - 1;
    indices[i] = slot + 1;
  }
  start("V")
    .num(sx, sy, sz)
    .list(ids, (id) => script.text(id));
  for (const slot of indices) script.num(slot);

  const requirements = {
    bounds: {
      min: { x: 0, y: 1, z: 0 },
      max: { x: sx - 1, y: sy - 1, z: sz - 1 },
    },
  };
  const count = indices.length;
  const packed: PackedVolume = {
    kind: "volume",
    dimension: "minecraft:overworld",
    bounds: siteReadBounds(requirements),
    resolution: 1,
    coverage: { requested: count, observed: count, unknown: 0, complete: true },
    capture: { startedAt: 0, completedAt: 0 },
    readCalls: 0,
    indices,
    palette: ids.map((block) => ({ block, states: {} })),
  };
  const check = () => JSON.stringify(validateSite(packed, requirements));
  const plans = () => {
    const { section, plans: floors } = renderVolume({
      origin: { x: 0, y: 0, z: 0 },
      size: [sx, sy, sz],
      packed,
      includeAnalysis: false,
      includeSection: true,
      includePlans: true,
    });
    return `${section}\n${floors}`;
  };
  wanted.push({
    name,
    said: [check(), plans()],
    times: [
      ["site check", time(check)],
      ["plans", time(plans)],
    ],
  });
}
volume("a clear site, 32x32x32", [32, 32, 32], (_x, y) =>
  y ? "air" : "stone"
);
volume("a town, 32x32x32", [32, 32, 32], (x, y, z) => {
  if (y < 3) return "stone";
  const wall = x % 8 === 0 || z % 8 === 0;
  if (y % 5 === 2) return "oak_planks";
  return wall ? (y % 5 === 4 && x % 3 === 1 ? "glass" : "stone_bricks") : "air";
});

// --- Blood -------------------------------------------------------------------

await withDriver(
  "bridge.parity.survey_speed.main",
  ["foundation", "build", "build-speed", "survey-speed"],
  async (run) => {
    const out = new Output(await run(script.bytes()));
    const show = (ms: number) => ms.toFixed(ms < 10 ? 3 : 1).padStart(7);
    console.log("milliseconds, TypeScript -> Blood");
    for (const { name, said, times } of wanted) {
      for (const text of said) assert.equal(out.text(), text, name);
      const columns = times.map(([part, ts]) => {
        const blood = median(
          Array.from({ length: out.count() }, () => out.count() / 1e6)
        );
        return `${part} ${show(ts)} -> ${show(blood)} (${(ts / blood).toFixed(0)}x)`;
      });
      console.log(`${name}\n    ${columns.join("\n    ")}`);
    }
    out.finish();
  },
  true
);
