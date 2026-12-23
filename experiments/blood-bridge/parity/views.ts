/**
 * Compares the Blood entity models and picture renderers with the TypeScript
 * originals.
 *
 *     bun experiments/blood-bridge/parity/views.ts [--seed=1] [--scenes=400]
 *
 * Both sides get the same scenes. Pictures are compared by decoded pixels, and
 * titles, captions and legends as text.
 *
 * `--part=models`, `fixed` or `random` runs one part, so that they can run side
 * by side.
 *
 * Bun takes sines from the system, which rounds a few of them wrongly and
 * differently on each platform; Blood rounds them all correctly. That can move
 * an edge of a turned entity by a pixel. A picture that differs is therefore
 * rendered again in TypeScript with exact sines: if Blood matches that one, it
 * is listed under "last bit of a sine", and anything else exits 1.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  entityIsoBoxes,
  entityModel,
  hitPart,
} from "../../../src/utils/render/entity-model.js";
import type { ModelPart } from "../../../src/utils/render/entity-model.js";
import type {
  MarkerKind,
  RenderedImage,
} from "../../../src/utils/render/grid-image.js";
import {
  entityKind,
  facingName,
  markerLegend,
  renderTerrainViews,
  renderVoxelViews,
  TERRAIN_VIEWS,
  viewCaption,
  VOXEL_VIEWS,
} from "../../../src/utils/render/views.js";
import type {
  EntityVisual,
  SceneEntity,
  ScenePlayer,
  TerrainViewInput,
} from "../../../src/utils/render/views.js";
import { exactSinCos, withExactTrig } from "./exact-trig.js";
import {
  decodePng,
  option,
  Output,
  Report,
  Script,
  withDriver,
} from "./harness.js";
import type { PackedScene } from "./harness.js";

const script = new Script();
const report = new Report();
/** Reads the results in the order they were asked for. */
const checks: ((out: Output) => void)[] = [];

function expectNumbers(group: string, what: string, want: number[]): void {
  checks.push((out) => {
    const got = want.map(() => out.num());
    // Object.is tells -0 from 0.
    const at = want.findIndex((v, i) => !Object.is(v, got[i]));
    report.add(
      group,
      at < 0 ? null : `${what} [${at}]: want ${want[at]}, got ${got[at]}`
    );
  });
}

function expectText(group: string, what: string, want: string): void {
  checks.push((out) => {
    const got = out.text();
    report.add(
      group,
      got === want ? null : `${what}: want "${want}", got "${got}"`
    );
  });
}

// --- Random input ----------------------------------------------------------

let state = option("seed", 1) >>> 0;

/** mulberry32: the same scenes on every run with the same seed. */
function random(): number {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (lo: number, hi: number) => lo + random() * (hi - lo);
const whole = (lo: number, hi: number) => Math.floor(between(lo, hi + 1));
const pick = <T>(xs: readonly T[]): T => xs[whole(0, xs.length - 1)]!;
const chance = (p: number) => random() < p;

// --- Entities --------------------------------------------------------------

const MATERIALS = [
  "diamond",
  "netherite",
  "golden",
  "iron",
  "chainmail",
  "leather",
  "wooden",
  "stone",
  "turtle",
  "copper",
];
const HELD = [
  "sword",
  "pickaxe",
  "axe",
  "shovel",
  "hoe",
  "spear",
  "block",
  "ingot",
];

const viewsSource = await readFile(
  join(import.meta.dir, "../../../src/utils/render/views.ts"),
  "utf8"
);

/** Every name in the marker tables, and those that have their own model. */
const NAMES = [
  ...new Set([
    ...[
      ...viewsSource
        .slice(
          viewsSource.indexOf("const HOSTILE"),
          viewsSource.indexOf("const NON_MOB")
        )
        .matchAll(/"(\w+)"/g),
    ].map((m) => m[1]!),
    .../const NON_MOB =\s*\/\^\(([^)]*)\)/.exec(viewsSource)![1]!.split("|"),
    ..."player villager villager_v2 zombie_villager pillager witch enderman chicken cow".split(
      " "
    ),
    ..."mooshroom sheep pig wolf cat horse donkey rabbit axolotl custom:thing".split(
      " "
    ),
    ..."player2 xzombie cow_ item2 skeleton_horse".split(" "),
  ]),
];

const yaws = () =>
  pick([
    between(-180, 180),
    between(-180, 180),
    Math.fround(between(-180, 180)),
    whole(-24, 24) * 15,
    whole(-8, 8) * 45,
    0,
    -0,
  ]);

function randomVisual(): EntityVisual {
  const worn = (parts: string[]) =>
    chance(0.4)
      ? pick([
          `minecraft:${pick(MATERIALS)}_${pick(parts)}`,
          `minecraft:${pick(parts)}`,
          "",
        ])
      : undefined;
  const slots = {
    head: worn(["helmet", "skull"]),
    chest: worn(["chestplate", "elytra"]),
    legs: worn(["leggings"]),
    feet: worn(["boots"]),
    mainhand: worn(HELD),
    offhand: worn(["shield", ...HELD]),
  };
  const visual: EntityVisual = {};
  if (chance(0.8)) visual.yaw = yaws();
  if (chance(0.3)) visual.width = pick([0.6, 0.25, 3, between(0, 2)]);
  if (chance(0.5)) visual.height = pick([0, -1, 40, 0.5, between(0, 4)]);
  if (chance(0.3)) visual.baby = chance(0.5);
  if (chance(0.5)) visual.color = whole(-1, 17);
  if (chance(0.3)) visual.sheared = chance(0.5);
  if (chance(0.6))
    visual.equipment = Object.fromEntries(
      Object.entries(slots).filter(([, id]) => id !== undefined)
    );
  return visual;
}

function entityAt(typeId: string, x: number, y: number, z: number) {
  const e: SceneEntity = { typeId, x, y, z };
  if (chance(0.85)) e.visual = randomVisual();
  return e;
}

const partNumbers = (p: ModelPart) => [p.x0, p.x1, p.y0, p.y1, p.z0, p.z1];

function entityCases(): void {
  for (const name of [...NAMES, "", "minecraft:minecraft:zombie"])
    for (const id of [name, `minecraft:${name}`]) {
      script.op("K").text(id);
      const kinds: MarkerKind[] = [
        "self",
        "player",
        "hostile",
        "passive",
        "item",
      ];
      const want = kinds.indexOf(entityKind(id));
      checks.push((out) => {
        const got = out.take(1)[0]!;
        report.add(
          "entity_kind",
          got === want ? null : `${id}: want ${want}, got ${got}`
        );
      });
    }

  const all = ["self", "player", "hostile", "passive", "item"] as const;
  for (let set = 0; set < 32; set++) {
    const kinds = all.filter((_, i) => set & (1 << i)).reverse();
    if (chance(0.5) && kinds.length > 0) kinds.push(kinds[0]!);
    script.op("L").count(kinds.length);
    for (const kind of kinds) script.op(String.fromCharCode(all.indexOf(kind)));
    expectText("marker_legend", kinds.join(), markerLegend(kinds));
  }

  for (let i = -3000; i <= 3000; i++) {
    const yaw = i % 2 ? i * 0.225 : between(-1000, 1000);
    script.op("F").num(yaw);
    expectText("facing_name", `yaw ${yaw}`, facingName(yaw));
  }

  for (let i = 0; i < 6000; i++) {
    const typeId = `minecraft:${NAMES[i % NAMES.length]!}`;
    const e = entityAt(
      typeId,
      between(-100, 100),
      between(-60, 300),
      whole(-50, 50)
    );
    const model = entityModel(e);
    const what = JSON.stringify(e);
    script.op("M").entity(e);
    checks.push((out) => {
      const parts = Array.from({ length: out.count() }, () => ({
        at: Array.from({ length: 6 }, () => out.num()),
        color: [...out.take(3)],
      }));
      const got = JSON.stringify([
        parts,
        out.num(),
        out.num(),
        out.take(1)[0] === 1,
      ]);
      const want = JSON.stringify([
        model.parts.map((p) => ({ at: partNumbers(p), color: p.color })),
        model.yaw,
        model.height,
        model.generic,
      ]);
      report.add("entity_model", got === want ? null : what);
    });

    const scale = pick([1, 1, 1, 2, 3]);
    const origin = { x: whole(-90, 90), y: whole(-60, 60), z: whole(-90, 90) };
    script.op("B").entity(e).num(scale, origin.x, origin.y, origin.z);
    const boxes = withExactTrig(() => entityIsoBoxes(e, scale, origin));
    checks.push((out) => {
      const got = Array.from({ length: out.count() }, () => ({
        at: Array.from({ length: 10 }, () => out.num()),
        color: [...out.take(3)],
      }));
      const want = boxes.map((b) => ({
        at: [b.cx, b.cy, b.cz, b.x0, b.x1, b.y0, b.y1, b.z0, b.z1, b.yaw],
        color: b.color,
      }));
      report.add(
        "entity_iso_boxes",
        JSON.stringify(got) === JSON.stringify(want) ? null : what
      );
    });

    for (const part of model.parts) {
      const o = { x: between(-3, 3), y: between(-1, 4), z: between(-3, 3) };
      const aim = {
        x: between(part.x0, part.x1) - o.x,
        y: between(part.y0, part.y1) - o.y,
        z: between(part.z0, part.z1) - o.z,
      };
      const d = chance(0.8)
        ? aim
        : { x: between(-1, 1), y: between(-1, 1), z: between(-1, 1) };
      if (chance(0.2)) d[pick(["x", "y", "z"] as const)] = pick([0, 1e-10]);
      script.op("H").num(...partNumbers(part), o.x, o.y, o.z, d.x, d.y, d.z);
      const hit = hitPart(part, o, d) ?? { distance: -1, light: -1 };
      expectNumbers("hit_part", what, [hit.distance, hit.light]);
    }
  }
}

// --- Sines -----------------------------------------------------------------

const system = { compared: 0, different: 0, most: 0 };

/**
 * `sin_cos` rounds correctly, which `Math.sin` does not promise: it is the
 * system's. The check is against exact values; how often the system's answer
 * differs, and by how much, is only printed.
 */
function trigCases(): void {
  const angles: number[] = [];
  for (let d = -3600; d <= 3600; d++) angles.push(((d / 5) * Math.PI) / 180);
  for (let i = 0; i < 10_000; i++) angles.push(between(-7, 7));
  for (let i = 0; i < 1000; i++) angles.push(between(-90_000, 90_000));
  for (const x of angles) {
    const exact = exactSinCos(x);
    script.op("S").num(x);
    expectNumbers("sin_cos", `angle ${x}`, exact);
    for (const [i, v] of [Math.sin(x), Math.cos(x)].entries()) {
      system.compared++;
      if (v === exact[i]) continue;
      system.different++;
      const error = Math.abs((v - exact[i]!) / exact[i]!);
      system.most = Math.max(system.most, error);
    }
  }
  // The compass rose of the isometric renderer and headings at 45 degrees.
  for (const [x, y] of [
    [1, 0.5],
    [-1, 0.5],
    [1, -0.5],
    [0, 1],
    [1, 0],
    [0, 0],
    [Math.SQRT1_2, Math.SQRT1_2],
    [3, 4],
  ] as const) {
    script.op("D").num(x, y);
    expectNumbers("distance", `${x},${y}`, [Math.hypot(x, y)]);
  }
}

// --- Pictures --------------------------------------------------------------

const drawn = { pictures: 0, pixels: 0 };
/** Pictures that differ, but match TypeScript with exact sines. */
const sineOnly: string[] = [];

function comparePicture(got: RenderedImage, want: RenderedImage) {
  if (got.title !== want.title)
    return `title "${got.title}", want "${want.title}"`;
  const size = `${got.width}x${got.height}`;
  if (got.width !== want.width || got.height !== want.height)
    return `size ${size}, want ${want.width}x${want.height}`;
  const a = decodePng(got.png);
  const b = decodePng(want.png);
  if (a.width !== got.width || a.height !== got.height)
    return `the PNG is ${a.width}x${a.height}, not ${size}`;
  if (Buffer.compare(a.pixels, b.pixels) === 0) return null;
  let first = -1;
  let count = 0;
  for (let i = 0; i < b.pixels.length; i++)
    if (a.pixels[i] !== b.pixels[i]) {
      if (first < 0) first = i;
      count++;
    }
  const p = Math.floor(first / 3);
  return `${count} channels differ, first at ${p % got.width},${Math.floor(p / got.width)} of ${size}: want ${b.pixels[first]}, got ${a.pixels[first]}`;
}

function expectImages(
  group: string,
  what: string,
  views: readonly string[],
  render: () => RenderedImage[]
): void {
  const want = render();
  if (want.length !== views.length) throw new Error("a view has no picture");
  checks.push((out) => {
    const count = out.count();
    if (count !== want.length)
      throw new Error(`${what}: ${count} pictures, want ${want.length}`);
    for (const [i, image] of want.entries()) {
      const title = out.text();
      const got = { title, width: out.num(), height: out.num() };
      const picture = { ...got, png: out.blob() };
      let wrong = comparePicture(picture, image);
      if (wrong && !comparePicture(picture, withExactTrig(render)[i]!)) {
        sineOnly.push(`${group}: ${what}, ${views[i]}: ${wrong}`);
        wrong = null;
      }
      drawn.pictures++;
      drawn.pixels += image.width * image.height;
      report.add(
        `${group}: ${views[i]}`,
        wrong && `${what}, ${views[i]}: ${wrong}`
      );
    }
  });
}

function voxels(group: string, what: string, scene: PackedScene): void {
  script.op("V").voxels(scene);
  expectImages(group, what, scene.views, () => renderVoxelViews(scene));
}

function terrain(group: string, what: string, scene: TerrainViewInput): void {
  script.op("T").terrain(scene);
  expectImages(group, what, scene.views, () => renderTerrainViews(scene));
}

type Block = PackedScene["packed"]["palette"][number];
const block = (name: string, states: Block["states"] = {}): Block => ({
  block: name.includes(":") ? name : `minecraft:${name}`,
  states,
});

/** One or more blocks of every shape, see-through or not, and air. */
const BLOCKS = [
  block("air"),
  block("cave_air"),
  block("void_air"),
  block("barrier"),
  block("stone"),
  block("grass_block"),
  block("dirt"),
  block("sand"),
  block("oak_planks"),
  block("oak_log", { pillar_axis: "x" }),
  block("oak_log", { pillar_axis: "y" }),
  block("spruce_leaves"),
  block("glass"),
  block("glass_pane"),
  block("red_stained_glass"),
  block("tinted_glass"),
  block("water", { liquid_depth: 0 }),
  block("water", { liquid_depth: 7 }),
  block("flowing_water"),
  block("ice"),
  block("iron_bars"),
  block("slime"),
  block("lava"),
  block("oak_slab", { "minecraft:vertical_half": "bottom" }),
  block("oak_slab", { "minecraft:vertical_half": "top" }),
  block("stone_slab", { top_slot_bit: true }),
  block("oak_double_slab"),
  block("white_carpet"),
  block("snow_layer"),
  block("rail"),
  block("poppy"),
  block("torch"),
  block("short_grass"),
  block("oak_fence"),
  block("cobblestone_wall"),
  block("iron_chain"),
  block("oak_door"),
  block("oak_trapdoor"),
  block("custom:machine"),
  block("mcp:unknown"),
];

function randomPlayer(at: () => [number, number, number]): ScenePlayer {
  const [x, y, z] = at();
  return { x, y, z, ...(chance(0.8) ? { yaw: yaws() } : {}) };
}

/** A place in or a little outside a box, on a cell's corner or centre or anywhere. */
function placeIn(origin: number, size: number, margin: number): number {
  const x = between(origin - margin, origin + size + margin);
  return pick([x, x, Math.floor(x), Math.floor(x) + 0.5, Math.fround(x)]);
}

const FAR = [0, 1, -7, 100, -1000, 29_999_900, -29_999_990];

function randomVoxels(): PackedScene {
  const most = pick([2, 5, 9, 14, 20]);
  const size: [number, number, number] = [
    whole(1, most),
    whole(1, most),
    whole(1, most),
  ];
  const [sx, sy, sz] = size;
  const origin = { x: pick(FAR), y: whole(-64, 200), z: pick(FAR) };
  const palette = Array.from({ length: whole(1, 14) }, () => pick(BLOCKS));
  const cells = sx * sy * sz;
  const indices = new Uint16Array(cells);
  const air = random();
  const unread = pick([0, 0, 0, 0.02, 0.5]);
  const ground = whole(0, sy);
  const runs = chance(0.5);
  for (let i = 0; i < cells; i++) {
    const y = Math.floor(i / (sx * sz));
    const same = runs && i > 0 && chance(0.7);
    if (same) indices[i] = indices[i - 1]!;
    else if (y >= ground && chance(air)) indices[i] = 1;
    else indices[i] = whole(1, palette.length);
    if (chance(unread)) indices[i] = pick([0, 0, palette.length + 1, 65535]);
  }
  if (chance(0.7)) palette[0] = block("air");
  const spot = (): [number, number, number] => [
    placeIn(origin.x, sx, 1),
    placeIn(origin.y, sy, 1),
    placeIn(origin.z, sz, 1),
  ];
  const scene: PackedScene = {
    origin,
    size,
    packed: { indices, palette },
    views: VOXEL_VIEWS.filter(() => chance(0.5)),
  };
  if (chance(0.5)) scene.cutY = whole(origin.y - 1, origin.y + sy);
  if (chance(0.2)) {
    const range = (o: number, n: number) => {
      const lo = whole(o - 2, o + n);
      return [lo, lo + whole(0, n)] as const;
    };
    const [x0, x1] = range(origin.x, sx);
    const [y0, y1] = range(origin.y, sy);
    const [z0, z1] = range(origin.z, sz);
    scene.crop = { x0, y0, z0, x1, y1, z1 };
    // A cut further below the crop gives TypeScript a negative number of rows,
    // which it draws as a broken frame or throws on. Blood draws none.
    const lowest = Math.max(origin.y, Math.min(y0, origin.y + sy - 1)) - 1;
    if (scene.cutY !== undefined) scene.cutY = Math.max(scene.cutY, lowest);
  }
  if (chance(0.5)) scene.player = randomPlayer(spot);
  if (chance(0.6))
    scene.entities = Array.from({ length: whole(1, 6) }, () =>
      entityAt(`minecraft:${pick(NAMES)}`, ...spot())
    );
  return scene;
}

const SURFACES = [
  "grass_block",
  "grass_block",
  "sand",
  "stone",
  "snow_layer",
  "short_grass",
  "poppy",
  "white_carpet",
  "oak_leaves",
  "oak_slab",
  "red_sandstone",
  "custom:machine",
].map((name) => block(name).block);

function randomTerrain(): TerrainViewInput {
  const cols = whole(1, pick([1, 8, 24, 40]));
  const rows = whole(1, pick([1, 8, 24, 40]));
  const x = pick(FAR);
  const z = pick(FAR);
  const level = whole(-50, 200);
  const rough = pick([0, 1, 4, 30]);
  const [missing, wet] = [pick([0, 0.05, 0.6, 1]), pick([0, 0.2, 1])];
  const columns: TerrainViewInput["columns"] = [];
  for (let dz = 0; dz < rows; dz++)
    for (let dx = 0; dx < cols; dx++) {
      const at = { x: x + dx, z: z + dz };
      if (chance(missing)) {
        if (chance(0.5))
          columns.push({
            ...at,
            y: chance(0.5) ? null : 3,
            blockName: null,
          });
        continue;
      }
      const y = level + whole(-rough, rough);
      if (chance(wet)) {
        const blockName = pick([
          "minecraft:water",
          "minecraft:flowing_water",
          "minecraft:lava",
          "minecraft:oak_leaves",
        ]);
        const depth = whole(1, 14);
        const ground = { groundY: y - depth, groundBlock: pick(SURFACES) };
        columns.push({ ...at, y, blockName, ...(chance(0.8) ? ground : {}) });
      } else columns.push({ ...at, y, blockName: pick(SURFACES) });
    }
  // Out of order, twice and out of bounds.
  if (chance(0.2)) columns.reverse();
  if (chance(0.2) && columns.length > 0)
    columns.push({ ...pick(columns), y: level + 2, blockName: SURFACES[0]! });
  if (chance(0.1))
    columns.push({ x: x + cols, z: z - 1, y: level, blockName: SURFACES[2]! });
  const swap = chance(0.3);
  const [x2, z2] = [x + cols - 1, z + rows - 1];
  const spot = (): [number, number, number] => [
    placeIn(x, cols, 1),
    placeIn(level, 6, 12),
    placeIn(z, rows, 1),
  ];
  const scene: TerrainViewInput = {
    bounds: swap ? { x: x2, z, x2: x, z2 } : { x, z, x2, z2 },
    columns,
    views: TERRAIN_VIEWS.filter(() => chance(0.5)),
  };
  if (chance(0.5)) scene.player = randomPlayer(spot);
  if (chance(0.6))
    scene.entities = Array.from({ length: whole(1, 8) }, () =>
      entityAt(`minecraft:${pick(NAMES)}`, ...spot())
    );
  if (chance(0.5))
    scene.regions = Array.from({ length: whole(1, 3) }, () => {
      const x0 = whole(x - 2, x + cols);
      const z0 = whole(z - 2, z + rows);
      return {
        label: pick([
          "c1",
          "SITE1",
          "a long label",
          "\u{1f600}\u{1f600}x",
          "",
          "\u00dfeta",
        ]),
        x0,
        z0,
        x1: x0 + whole(0, cols),
        z1: z0 + whole(0, rows),
        ...(chance(0.7)
          ? { color: [whole(0, 255), whole(0, 255), whole(0, 255)] as const }
          : {}),
      };
    });
  return scene;
}

/** A scene of the given size where `at` names the block of each cell. */
function built(
  size: [number, number, number],
  at: (x: number, y: number, z: number) => Block | null
): PackedScene {
  const palette: Block[] = [];
  const indices = new Uint16Array(size[0] * size[1] * size[2]);
  let i = 0;
  for (let y = 0; y < size[1]; y++)
    for (let z = 0; z < size[2]; z++)
      for (let x = 0; x < size[0]; x++) {
        const cell = at(x, y, z);
        if (cell && !palette.includes(cell)) palette.push(cell);
        indices[i++] = cell ? palette.indexOf(cell) + 1 : 0;
      }
  const origin = { x: -5, y: 60, z: 12 };
  return { origin, size, packed: { indices, palette }, views: VOXEL_VIEWS };
}

function fixedCases(): void {
  for (const view of VOXEL_VIEWS)
    for (const source of ["terrain", "voxel"] as const)
      for (const cut of [false, true]) {
        if (
          source === "terrain" &&
          !(TERRAIN_VIEWS as readonly string[]).includes(view)
        )
          continue;
        script
          .op("c")
          .text(view)
          .flag(source === "terrain")
          .flag(cut);
        expectText(
          "captions",
          `${view} ${source} ${cut}`,
          viewCaption(view, source, cut)
        );
      }

  // Every block alone, then as a layer between others, from all sides.
  for (const b of [...BLOCKS, null]) {
    const name = b ? JSON.stringify(b) : "unread";
    voxels(
      "one block",
      name,
      built([1, 1, 1], () => b)
    );
    voxels(
      "layers",
      name,
      built([4, 3, 3], (x, y) =>
        y === 1 ? b : x === y ? BLOCKS[4]! : x === 3 ? BLOCKS[12]! : BLOCKS[0]!
      )
    );
  }

  const stone = BLOCKS[4]!;
  for (const size of [
    [0, 0, 0],
    [0, 3, 3],
    [3, 0, 3],
    [3, 3, 0],
  ] as [number, number, number][])
    voxels(
      "empty",
      size.join("x"),
      built(size, () => stone)
    );
  voxels(
    "empty",
    "only air",
    built([5, 4, 3], () => BLOCKS[0]!)
  );
  // The indices end early: the rest is unread.
  const short = built([4, 4, 4], () => stone);
  short.packed.indices = short.packed.indices.slice(0, 30);
  voxels("empty", "missing indices", short);

  for (const size of [
    [1, 64, 1],
    [64, 1, 1],
    [1, 1, 64],
    [64, 8, 64],
    [32, 32, 32],
    [64, 3, 2],
    [27, 40, 33],
  ] as [number, number, number][]) {
    const what = size.join("x");
    voxels(
      "sizes",
      `solid ${what}`,
      built(size, () => stone)
    );
    const scene = built(size, (x, y, z) =>
      y > (x * 7 + z * 3) % (size[1] + 3)
        ? BLOCKS[0]!
        : BLOCKS[4 + ((x + y * 3 + z) % 30)]!
    );
    voxels("sizes", `mixed ${what}`, scene);
    for (const cut of [
      -1,
      0,
      Math.floor(size[1] / 2),
      size[1] - 1,
      size[1] + 5,
    ])
      voxels("cuts", `${what} at ${cut}`, { ...scene, cutY: 60 + cut });
  }

  // Every entity at angles where a side is seen edge-on, and between them.
  for (const [i, name] of NAMES.entries())
    for (const yaw of [i * 45, whole(-180, 180), between(-180, 180)]) {
      const e = entityAt(`minecraft:${name}`, -2.5, 61, 14.5);
      e.visual = { ...e.visual, yaw };
      const scene = built([5, 4, 5], (_, y) => (y ? BLOCKS[0]! : stone));
      const views = VOXEL_VIEWS.filter((v) => v.startsWith("iso_"));
      voxels("entities", `${name} at ${yaw}`, {
        ...scene,
        views,
        entities: [e],
      });
    }

  const bounds = { x: 3, z: -4, x2: 12, z2: 5 };
  terrain("empty", "terrain without columns", {
    bounds,
    columns: [],
    views: TERRAIN_VIEWS,
    player: { x: 5, y: 70, z: 0 },
  });
  const flat = Array.from({ length: 4096 }, (_, i) => ({
    x: i % 64,
    z: i >> 6,
    y: 60 + ((i * 7) % 5),
    blockName: SURFACES[i % SURFACES.length]!,
  }));
  terrain("sizes", "terrain 64x64", {
    bounds: { x: 0, z: 0, x2: 63, z2: 63 },
    columns: flat,
    views: TERRAIN_VIEWS,
  });
}

function randomCases(): void {
  const count = option("scenes", 400);
  for (let i = 0; i < count; i++) {
    voxels("random blocks", `scene ${i}`, randomVoxels());
    terrain("random terrain", `scene ${i}`, randomTerrain());
  }
}

// --- Run -------------------------------------------------------------------

const part = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
if (!part || part === "models") {
  trigCases();
  entityCases();
}
if (!part || part === "fixed") fixedCases();
if (!part || part === "random") randomCases();

await withDriver(
  "bridge.parity.views.main",
  ["foundation", "views"],
  async (run) => {
    const out = new Output(await run(script.bytes()));
    for (const check of checks) check(out);
    out.finish();
  }
);
const clean = report.print();
console.log(
  `last bit of a sine: ${sineOnly.length} pictures differ from TypeScript, and match it with exact sines`
);
for (const line of sineOnly) console.log(`  ${line}`);
console.log(`pictures: ${drawn.pictures}, pixels: ${drawn.pixels}`);
if (system.compared > 0)
  console.log(
    `Math.sin and Math.cos on this system: ${system.different} of ${system.compared} values not correctly rounded, by at most ${system.most.toExponential(1)} of the value`
  );
if (!clean) process.exit(1);
