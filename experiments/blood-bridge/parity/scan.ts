/**
 * Compares `scan` with `action: "inspect"` and bounds in the Blood and TypeScript bridges.
 * `survey.ts` compares the other actions and snapshots.
 *
 *     blood build -o /tmp/blood-bridge
 *     bun experiments/blood-bridge/parity/scan.ts /tmp/blood-bridge [--seed=1] [--random=300]
 *
 * `--parts=4 --part=0` runs a quarter of the cases, so that four copies can run at once.
 *
 * Each bridge has its own fake pack in front of an identical fake world. Every
 * case sends both the same arguments and compares the exact text of the results, the
 * pictures, and what the two packs were asked to do. There is no accepted difference apart from
 * random handles and times, which the script checks. Exits 1 on any mismatch.
 */
import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";
import type { Task } from "../../../src/transport/pack-bridge.js";
import { option } from "./harness.js";
import {
  air,
  block,
  type Block,
  type Bounds,
  breakOn,
  type Case,
  compareAll,
  compared,
  entity,
  ok,
  p,
  random,
  refused,
  requests,
  type Scene,
  setPack,
  startBridges,
  withoutHandles,
} from "./scan-bridges.js";

/** A case of one call. */
type Call = Omit<Case, "steps"> & { args: unknown; fails?: string };

// --- Cases -------------------------------------------------------------------

const box = (a: Bounds["min"], b: Bounds["max"]): Bounds => ({
  min: a,
  max: b,
});
const text = (bounds: unknown, render: Record<string, unknown> = {}) => ({
  action: "inspect",
  bounds,
  render: { format: "text", ...render },
});
const small = box(p(0, 60, 0), p(7, 66, 7));
const cube16 = box(p(0, 60, 0), p(15, 75, 15));
const cube24 = box(p(0, 60, 0), p(23, 83, 23));
const cube32 = box(p(-16, 60, -16), p(15, 91, 15));

/** A house with a door, windows, a slab roof and a lamp, on grass. */
function house(x: number, y: number, z: number): Block {
  if (y < 60) return block("dirt");
  if (y === 60) return block("grass_block");
  if (x < 1 || x > 6 || z < 1 || z > 6 || y > 65) return air;
  if (y === 65)
    return block("oak_slab", { "minecraft:vertical_half": "bottom" });
  const wall = x === 1 || x === 6 || z === 1 || z === 6;
  if (!wall) return x === 3 && z === 3 && y === 64 ? block("lantern") : air;
  if (z === 1 && x === 3 && y < 63)
    return block("wooden_door", { upper_block_bit: y === 62, direction: 1 });
  if (y === 63 && (x === 3 || z === 3)) return block("glass_pane");
  return block((x + z) % 2 ? "oak_planks" : "cobblestone");
}
const checker = (x: number, y: number, z: number) =>
  (x + y + z) & 1 ? block("stone") : block("sand");
const stone = () => block("stone");
/** Thirteen materials, some with the same count, and states that do not matter. */
const many = (x: number, y: number, z: number): Block => {
  const names =
    "stone dirt sand glass oak_log torch bricks clay ice mud tuff calcite gravel".split(
      " "
    );
  const i = (x * 7 + y * 3 + z * 5) % 17;
  return i < names.length ? block(names[i]!, { age: (x + z) % 3 }) : air;
};

const crowd = (count: number, kinds: number) =>
  Array.from({ length: count }, (_, i) =>
    entity(`minecraft:kind_${i % kinds}`, p((i % 8) + 0.5, 61, (i >> 3) % 8))
  );

const farAway = box(p(5000, 60, 5000), p(5015, 75, 5015));
const isFar = (x: number) => x >= 4000;
const isSlice = (offset: number) => (task: Task) =>
  task.type === "blockQueryOp" &&
  task.op === "scan_region" &&
  task.offset === offset;

type RegionData = {
  offset: number;
  count: number;
  palette: unknown[];
  indices: unknown[];
  uniform?: Block;
  base?: Block;
  exceptions?: Array<[number, unknown]>;
};
/** Changes the data of the first answer to one slice. */
const spoil =
  (offset: number, change: (data: RegionData) => unknown): Scene["tamper"] =>
  (task, nth, answer) => {
    if (task.op !== "scan_region" || task.offset !== offset || nth > 1) return;
    const data = structuredClone(answer.data) as RegionData;
    return { ...answer, data: change(data) ?? data };
  };

const worlds: Call[] = [
  { name: "house", args: text(small), scene: { block: house } },
  {
    name: "house, cut",
    args: text(small, { cut_y: 62 }),
    scene: { block: house },
  },
  {
    name: "one cell",
    args: text(box(p(3, 61, 1), p(3, 61, 1))),
    scene: { block: house },
  },
  { name: "one cell of air", args: text(box(p(0, 90, 0), p(0, 90, 0))) },
  {
    name: "corners in any order",
    args: text(box(p(7, 60, 7), p(0, 66, 0))),
    scene: { block: house },
  },
  {
    name: "world corners",
    args: text(box(p(-30000000, -64, 29999999), p(-29999999, -63, 30000000))),
    scene: { block: stone },
  },
  {
    name: "whole height",
    args: text(box(p(-1, -64, -1), p(0, 319, 0))),
    scene: { block: house },
  },
  { name: "uniform air", args: text(cube24) },
  { name: "uniform stone", args: text(cube32), scene: { block: stone } },
  {
    name: "uniform with states",
    args: text(cube24),
    scene: {
      block: () => block("oak_log", { pillar_axis: "y", stripped_bit: false }),
    },
  },
  {
    name: "sparse",
    args: text(cube32),
    scene: {
      block: (x, y, z) => (x === 3 && z === 3 && y < 70 ? block("glass") : air),
    },
  },
  {
    name: "64 exceptions",
    args: text(cube24),
    scene: {
      block: (x, y, z) =>
        z === 0 && y < 68 && x < 8 ? many(x, y, z + 1) : stone(),
    },
  },
  {
    name: "65 exceptions",
    args: text(cube24),
    scene: {
      block: (x, y, z) =>
        (z === 0 && y < 68 && x < 8) || (x === 9 && y === 61 && z === 9)
          ? block("bricks")
          : air,
    },
  },
  { name: "mixed, largest box", args: text(cube32), scene: { block: checker } },
  {
    name: "flat largest box",
    args: text(box(p(0, 60, 0), p(255, 60, 127))),
    scene: { block: many },
  },
  {
    name: "long box",
    args: text(box(p(0, 60, 0), p(8191, 60, 3))),
    scene: { block: many },
  },
  {
    name: "many chunks",
    args: text(box(p(0, 60, 0), p(1151, 60, 27))),
    scene: { block: stone },
  },
  {
    name: "wide, one character per 2 cells",
    args: text(box(p(0, 60, 0), p(64, 66, 7))),
    scene: { block: house },
  },
  {
    name: "deep, one character per 3 cells",
    args: text(box(p(0, 60, 0), p(7, 66, 128))),
    scene: { block: house },
  },
  {
    name: "8191 cells",
    args: text(box(p(0, 0, 0), p(8190, 0, 0))),
    scene: { block: stone },
  },
  {
    name: "2049 cells",
    args: text(box(p(0, 0, 0), p(2048, 0, 0))),
    scene: { block: checker },
  },
  { name: "thirteen materials", args: text(cube16), scene: { block: many } },
  {
    name: "every character",
    args: text(box(p(0, 0, 0), p(45, 0, 0))),
    scene: {
      block: (x) =>
        block(
          "trapdoor stone_bricks water lava glass_pane fence_gate stone_slab sea_lantern soul_torch redstone_lamp candle campfire shroomlight ochre_froglight cobblestone_wall wall_sign cut_copper smooth_stone deepslate_tiles deepslate snow_layer flower_pot chest stripped_oak_log crimson_nylium basalt blue_ice mud packed_mud end_stone end_bricks chain oak_leaves tallgrass iron_block gold_block glowstone lantern light_block barrier white_wool glazed_x dirt_path grass_path stone_stairs iron_door".split(
            " "
          )[x] ?? "air"
        ),
    },
  },
  {
    name: "three kinds of air and custom blocks",
    args: text(box(p(0, 0, 0), p(7, 0, 0))),
    scene: {
      block: (x) =>
        [
          air,
          block("cave_air"),
          block("void_air"),
          { block: "my.mod:odd/glass-x", states: {} },
        ][x % 4]!,
    },
  },
];

const loading: Call[] = [
  {
    name: "unloaded",
    args: text(farAway),
    scene: { block: many, unloaded: isFar },
  },
  {
    name: "unloaded, large",
    args: text(box(p(5000, 60, 5000), p(5031, 91, 5031))),
    scene: { block: many, unloaded: isFar },
  },
  {
    name: "unloaded, uniform",
    args: text(box(p(5000, 60, 5000), p(5031, 91, 5031))),
    scene: { block: stone, unloaded: isFar },
  },
  {
    name: "unloaded, one cell",
    args: text(box(p(5000, 60, 0), p(5000, 60, 0))),
    scene: { block: stone, unloaded: isFar },
  },
  {
    name: "slow to load",
    args: text(farAway),
    scene: { block: many, unloaded: isFar, slowness: 1 },
  },
  {
    name: "never loads",
    args: text(farAway),
    scene: { block: many, unloaded: isFar, slowness: 99 },
  },
  {
    name: "no ticking area left",
    args: text(farAway),
    scene: { unloaded: isFar, refuseAreas: true },
  },
  {
    name: "half unloaded",
    args: text(box(p(3990, 60, 0), p(4009, 79, 19))),
    scene: { block: many, unloaded: isFar },
  },
  {
    name: "half unloaded, large",
    args: text(box(p(3984, 60, 0), p(4015, 91, 31))),
    scene: { block: checker, unloaded: isFar },
  },
  {
    name: "a few cells unloaded",
    args: text(cube16),
    scene: { block: many, unloaded: (x, y, z) => (x * y * z) % 97 === 5 },
  },
  {
    name: "some unreadable",
    args: text(cube16),
    scene: { block: many, unreadable: (x, _, z) => x === 4 && z > 6 },
  },
  {
    name: "one slice unreadable",
    args: text(cube24),
    scene: { block: checker, unreadable: (_x, y) => y === 70 },
  },
  {
    name: "nothing readable, image",
    args: { action: "inspect", bounds: small },
    scene: { unreadable: () => true },
  },
];

const answers: Call[] = [
  {
    name: "a slice refused once",
    args: text(cube24),
    scene: {
      block: checker,
      tamper: (t, n) =>
        isSlice(4096)(t) && n === 1 ? refused(t.id) : undefined,
    },
  },
  {
    name: "the first slice refused once",
    args: text(cube24),
    scene: {
      block: checker,
      tamper: (t, n) => (isSlice(0)(t) && n === 1 ? refused(t.id) : undefined),
    },
  },
  {
    name: "every slice refused",
    args: text(cube24),
    scene: {
      block: checker,
      tamper: (t) => (t.op === "scan_region" ? refused(t.id) : undefined),
    },
  },
  {
    name: "every read refused",
    args: text(small),
    scene: {
      block: house,
      tamper: (t) => (t.op === "loaded" ? undefined : refused(t.id)),
    },
  },
  {
    name: "result too large to keep",
    args: text(cube16),
    scene: {
      block: many,
      tamper: (t, n, a) =>
        isSlice(0)(t) && n === 1
          ? { ...a, detailUnavailable: true }
          : undefined,
    },
  },
  {
    name: "slice for another offset",
    args: text(cube16),
    scene: {
      block: many,
      tamper: spoil(2048, (d) => {
        d.offset = 0;
      }),
    },
  },
  {
    name: "slice cut short",
    args: text(cube16),
    scene: {
      block: many,
      tamper: spoil(0, (d) => {
        d.indices.pop();
      }),
    },
  },
  {
    name: "no data",
    args: text(cube16),
    scene: { block: many, tamper: spoil(0, () => null) },
  },
  {
    name: "bad palette entries",
    args: text(cube16),
    scene: {
      block: many,
      tamper: spoil(0, (d) => {
        d.palette[0] = { block: "No Colon", states: {} };
        d.palette[1] = { block: "minecraft:stone", states: { a: [1] } };
        d.palette[2] = null;
      }),
    },
  },
  {
    name: "bad indices",
    args: text(cube16),
    scene: {
      block: many,
      tamper: spoil(0, (d) => {
        d.indices[5] = 9999;
        d.indices[6] = -7;
        d.indices[7] = 1.5;
        d.indices[8] = "1";
        d.indices[9] = null;
      }),
    },
  },
  {
    name: "uniform with an extra member",
    args: text(cube24),
    scene: { block: stone, tamper: spoil(0, (d) => ({ ...d, more: 1 })) },
  },
  {
    name: "uniform for a smaller box",
    args: text(cube24),
    scene: {
      block: stone,
      tamper: spoil(0, (d) => {
        d.count--;
      }),
    },
  },
  {
    name: "uniform without states",
    args: text(cube24),
    scene: {
      block: stone,
      tamper: spoil(0, (d) => {
        d.uniform = { block: "minecraft:stone" } as Block;
      }),
    },
  },
  {
    name: "exceptions out of order",
    args: text(cube24),
    scene: {
      block: (x, y, z) => (y === 60 && z === 0 && x < 9 ? block("glass") : air),
      tamper: spoil(0, (d) => {
        d.exceptions?.reverse();
      }),
    },
  },
  {
    name: "an exception outside the box",
    args: text(cube24),
    scene: {
      block: (x, y, z) => (y === 60 && z === 0 && x < 9 ? block("glass") : air),
      tamper: spoil(0, (d) => {
        d.exceptions?.push([24 ** 3, block("glass")]);
      }),
    },
  },
  {
    name: "sparse without exceptions",
    args: text(cube24),
    scene: {
      block: (x, y, z) => (y === 60 && z === 0 && x < 9 ? block("glass") : air),
      tamper: spoil(0, (d) => {
        d.exceptions = [];
      }),
    },
  },
  {
    name: "single cells answered twice, wrongly and out of place",
    args: text(cube16),
    scene: {
      block: many,
      unloaded: (x, y, z) => (x * y * z) % 97 === 5,
      tamper: (t, n, a) => {
        if (t.op !== "scan" || n > 1) return;
        const { blocks } = structuredClone(a.data) as {
          blocks: Array<Record<string, unknown>>;
        };
        const [one, two, three, four, five, six] = blocks;
        blocks.push({ ...one, block: "minecraft:bricks" }, { ...two });
        blocks.push({ ...one, x: 99 }, { block: "minecraft:bricks" });
        Object.assign(three!, { loaded: "yes" });
        Object.assign(four!, { unloaded: true });
        Object.assign(five!, { block: "minecraft:air", states: undefined });
        Object.assign(six!, { block: "minecraft:stone", states: undefined });
        return ok(t.id, { blocks: blocks.reverse() });
      },
    },
  },
];

const packs: Call[] = (
  [
    ["no sparse answers", { sparseRegions: false }],
    ["no uniform answers", { uniformRegions: false }],
    ["no ranges", { regionRanges: false }],
    ["no region reads", { regionReads: false }],
    ["no readiness probe", { regionReadiness: false }],
  ] as const
).flatMap(([name, pack]): Call[] => [
  {
    name: `${name}: sparse world`,
    pack,
    args: text(cube24),
    scene: {
      block: (x, y, z) => (x === 3 && z === 3 && y < 70 ? block("glass") : air),
    },
  },
  {
    name: `${name}: uniform world`,
    pack,
    args: text(cube24),
    scene: { block: stone },
  },
  {
    name: `${name}: mixed world`,
    pack,
    args: text(cube16),
    scene: { block: many },
  },
  {
    name: `${name}: half unloaded`,
    pack,
    args: text(box(p(3990, 60, 0), p(4009, 79, 19))),
    scene: { block: many, unloaded: isFar },
  },
]);

const entities: Call[] = [
  {
    name: "entities in, around and outside the box",
    args: text(small),
    scene: {
      block: house,
      entities: [
        entity("minecraft:cow", p(3.25, 61, 3.75), {
          nameTag: 'Mrs "Moo" ❤\n',
        }),
        entity("minecraft:cow", p(0, 58, 0)),
        entity("minecraft:pig", p(7.999, 67, 7.999)),
        entity("minecraft:pig", p(8, 61, 3)),
        entity("minecraft:bat", p(3, 57.99, 3)),
        entity("minecraft:bat", p(3, 67.01, 3)),
        entity("minecraft:sheep", p(1e-7, 61.12345678901234, 2), {
          visual: { yaw: -12.5, baby: true, sheared: true, equipment: {} },
        }),
      ],
    },
  },
  { name: "64 entities", args: text(small), scene: { entities: crowd(64, 5) } },
  {
    name: "result over 32 KB",
    args: text(box(p(0, -64, 0), p(63, 319, 0))),
    scene: {
      block: many,
      entities: crowd(64, 5).map((e) => ({
        ...e,
        location: { ...e.location, z: 0 },
      })),
    },
  },
  {
    name: "too many entities of many kinds",
    args: text(small),
    scene: { entities: crowd(70, 15) },
  },
];

const pictures: Call[] = [
  {
    name: "image by default",
    args: { action: "inspect", bounds: small },
    scene: { block: house },
  },
  {
    name: "image, empty render",
    args: { action: "inspect", bounds: small, render: {} },
    scene: { block: house },
  },
  {
    name: "image, some views",
    args: {
      action: "inspect",
      bounds: small,
      dimension: "minecraft:overworld",
      render: { format: "image", views: ["top", "north", "iso_sw", "top"] },
    },
    scene: { block: house },
  },
  {
    name: "image, other views, cut",
    args: {
      action: "inspect",
      bounds: small,
      render: { views: ["iso", "iso_se", "iso_nw", "iso_ne"], cut_y: 62 },
    },
    scene: { block: house },
  },
  {
    name: "image, top, cut",
    args: {
      action: "inspect",
      bounds: small,
      render: { views: ["top", "west"], cut_y: 60 },
    },
    scene: { block: house },
  },
];

const withPoint = (change: Record<string, unknown>) =>
  text({ min: { ...p(0, 60, 0), ...change }, max: p(3, 63, 3) });
const invalid: Call[] = [
  {
    name: "too large by one layer",
    args: text(box(p(0, 0, 0), p(31, 32, 31))),
    fails: "Volume bounds exceed 32768 cells.",
  },
  {
    name: "enormous",
    args: text(box(p(-30000000, -64, -30000000), p(30000000, 319, 30000000))),
    fails: "Volume bounds exceed 32768 cells.",
  },
  {
    name: "too large and a bad cut",
    args: text(cube32.min && box(p(0, 0, 0), p(63, 63, 63)), { cut_y: 200 }),
    fails: "Volume bounds exceed 32768 cells.",
  },
  {
    name: "cut above",
    args: text(small, { cut_y: 67 }),
    fails: "cut_y must be within the observed volume.",
  },
  {
    name: "cut below, image",
    args: { action: "inspect", bounds: small, render: { cut_y: 59 } },
    fails: "cut_y must be within the observed volume.",
  },
  ...Object.entries({
    "x fraction": withPoint({ x: 0.5 }),
    "x string": withPoint({ x: "0" }),
    "x null": withPoint({ x: null }),
    "x missing": text({ min: { y: 1, z: 1 }, max: p(3, 63, 3) }),
    "x too low": withPoint({ x: -30000001 }),
    "z too high": withPoint({ z: 30000001 }),
    "x beyond safe integers": withPoint({ x: 1e16 }),
    "z beyond safe integers": withPoint({ z: -1e300 }),
    "y too low": withPoint({ y: -65 }),
    "y too high": withPoint({ y: 320 }),
    "three numbers out of range": text(box(p(-30000001, -65, 0), p(0, 400, 0))),
    "extra coordinate": withPoint({ w: 1 }),
    "extra coordinates": withPoint({ w: 1, "a b": 2 }),
    "extra in bounds": text({ ...small, mid: 1 }),
    "extra argument": { ...text(small), extra: 1 },
    "extra arguments": { ...text(small), extra: 1, 'quo"te': 2 },
    "extra in render": text(small, { zoom: 2 }),
    "everything out of range": {
      ...text(withPoint({ y: 999, q: 1 }).bounds, {
        cut_y: 320,
        views: [],
        zoom: 2,
      }),
      extra: 1,
    },
    "bounds missing": { action: "inspect" },
    "bounds null": text(null),
    "bounds list": text([p(0, 0, 0), p(1, 1, 1)]),
    "min list": text({ min: [0, 0, 0], max: p(1, 1, 1) }),
    "max missing": text({ min: p(0, 0, 0) }),
    "no arguments": {},
    "action missing": { bounds: small },
    "action unknown": { action: "look", bounds: small },
    "action number": { action: 1, bounds: small },
    "other dimension": { ...text(small), dimension: "minecraft:nether" },
    "dimension null": { ...text(small), dimension: null },
    "render null": { action: "inspect", bounds: small, render: null },
    "render list": { action: "inspect", bounds: small, render: [] },
    "no views": text(small, { views: [] }),
    "five views": text(small, {
      views: ["top", "iso", "north", "south", "east"],
    }),
    "unknown view": text(small, { views: ["up"] }),
    "views string": text(small, { views: "top" }),
    "view number": text(small, { views: [1] }),
    "format unknown": text(small, { format: "svg" }),
    "format null": text(small, { format: null }),
    "cut fraction": text(small, { cut_y: 61.5 }),
    "cut out of the world": text(small, { cut_y: 320 }),
    "bounds and a snapshot": { ...text(small), snapshot_id: "x" },
    "bounds and an empty snapshot": { ...text(small), snapshot_id: "" },
    "bounds and a long snapshot": {
      ...text(small),
      snapshot_id: "x".repeat(200),
    },
    "bounds, a snapshot and a candidate": {
      ...text(small),
      snapshot_id: "x",
      candidate_id: "y",
    },
    "bounds, a snapshot and a bad candidate": {
      ...text(small),
      snapshot_id: "x",
      candidate_id: 5,
    },
    "bounds and a numeric snapshot": { ...text(small), snapshot_id: 5 },
    "bounds and a candidate": { ...text(small), candidate_id: "candidate-1" },
  }).map(([name, args]): Call => ({ name, args })),
];

const changed = "World connection changed";
const lost: Call[] = [
  {
    name: "pack stops during the first slice",
    args: text(cube32),
    scene: { block: checker, before: breakOn("stop", isSlice(0)) },
    fails: changed,
  },
  {
    name: "pack stops midway",
    args: text(cube32),
    scene: { block: checker, before: breakOn("stop", isSlice(10240)) },
    fails: changed,
  },
  {
    name: "pack restarts midway",
    args: text(cube32),
    scene: { block: checker, before: breakOn("crash", isSlice(10240)) },
    fails: changed,
  },
  {
    name: "pack restarts while loading",
    args: text(farAway),
    scene: {
      unloaded: isFar,
      before: breakOn(
        "crash",
        (t) => t.type === "blockQueryOp" && t.op === "loaded"
      ),
    },
    fails: changed,
  },
  {
    name: "pack restarts while adding the area",
    args: text(farAway),
    scene: {
      unloaded: isFar,
      before: breakOn("crash", (t) => t.type === "cmd"),
    },
    fails: changed,
  },
  {
    name: "pack restarts during the entity query",
    args: text(small),
    scene: {
      block: house,
      before: breakOn("crash", (t) => t.type === "entityOp"),
    },
    fails: changed,
  },
];

// --- Random cases ------------------------------------------------------------

const NAMES =
  "stone dirt grass_block water sand oak_planks stone_bricks glass white_stained_glass oak_door iron_trapdoor stone_slab oak_stairs torch sea_lantern chest cobblestone_wall oak_leaves cave_air bedrock copper_block".split(
    " "
  );

function randomCase(seed: number): Call {
  const pick = random(seed);
  const chance = (percent: number) => pick(100) < percent;
  const origin = p(
    chance(10) ? 29_999_900 : pick(400) - 200,
    pick(320) - 64,
    pick(400) - 200
  );
  // Mostly small boxes; some that are as large as allowed, and some larger.
  const edge = [4, 9, 20, 33, 90][pick(5)]!;
  const max = p(
    Math.min(30_000_000, origin.x + pick(edge)),
    Math.min(319, origin.y + pick(edge)),
    Math.min(30_000_000, origin.z + pick(edge))
  );
  const palette = Array.from({ length: 1 + pick(9) }, () =>
    block(
      NAMES[pick(NAMES.length)]!,
      chance(30) ? { facing: pick(4), open: chance(50) } : {}
    )
  );
  const salt = pick(2 ** 31);
  const noise = (x: number, y: number, z: number, n: number) => {
    let h = Math.imul(x + salt, 73856093) ^ Math.imul(y, 19349663);
    h = Math.imul(h ^ Math.imul(z, 83492791), 2654435761);
    return ((h ^ (h >>> 15)) >>> 0) % n;
  };
  const style = pick(4);
  const filling = (x: number, y: number, z: number): Block => {
    if (style === 0) return palette[0]!;
    if (style === 1)
      return noise(x, y, z, 900)
        ? air
        : palette[noise(x, z, y, palette.length)]!;
    if (style === 2) return palette[Math.abs(y >> 2) % palette.length]!;
    return noise(x, y, z, 3) ? air : palette[noise(x, z, y, palette.length)]!;
  };
  const edgeX = origin.x + pick(max.x - origin.x + 1);
  const gaps = pick(6);
  const missing: Scene["unloaded"] =
    gaps === 0
      ? (x) => x >= edgeX
      : gaps === 1
        ? (x, y, z) => noise(x, y, z, 40) === 0
        : gaps === 2
          ? () => true
          : undefined;
  const stays = chance(30);
  const flip = chance(20);
  const cut = chance(25)
    ? Math.min(319, origin.y + pick(max.y - origin.y + 2))
    : undefined;
  const views = ["top", "iso", "iso_nw", "north", "west"].filter(() =>
    chance(40)
  );
  const pack = chance(20)
    ? {
        [[
          "sparseRegions",
          "uniformRegions",
          "regionRanges",
          "regionReads",
          "regionReadiness",
        ][pick(5)]!]: false,
      }
    : undefined;
  return {
    name: `random ${seed}`,
    args: {
      action: "inspect",
      bounds: flip ? box(max, origin) : box(origin, max),
      render: {
        ...(chance(85) ? { format: "text" } : {}),
        ...(cut !== undefined ? { cut_y: cut } : {}),
        ...(views.length && views.length < 5 ? { views } : {}),
      },
    },
    scene: {
      block: filling,
      ...(missing
        ? stays
          ? { unreadable: missing }
          : { unloaded: missing }
        : {}),
      ...(chance(5) ? { slowness: 1 } : {}),
      ...(chance(5) ? { refuseAreas: true } : {}),
      entities: Array.from({ length: chance(40) ? pick(12) : 0 }, () =>
        entity(
          `minecraft:${["cow", "pig", "player"][pick(3)]}`,
          p(
            origin.x - 2 + pick(100 * (max.x - origin.x + 5)) / 100,
            origin.y - 3 + pick(100 * (max.y - origin.y + 7)) / 100,
            origin.z - 2 + pick(100 * (max.z - origin.z + 5)) / 100
          ),
          chance(30) ? { nameTag: `N${pick(9)}` } : {}
        )
      ),
    },
    ...(pack ? { pack } : {}),
  };
}

// --- Main --------------------------------------------------------------------

const executable = process.argv[2];
assert(executable, "Usage: bun parity/scan.ts BLOOD_BRIDGE");
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
const seed = option("seed", 1);
const parts = option("parts", 1);
const part = option("part", 0);
const cases = [
  ...worlds,
  ...loading,
  ...answers,
  ...packs,
  ...entities,
  ...pictures,
  ...invalid,
  ...lost,
  ...Array.from({ length: option("random", 300) }, (_, i) =>
    randomCase(seed * 1_000_000 + i)
  ),
]
  .filter((c) => !only || c.name.includes(only))
  .filter((_, i) => i % parts === part)
  .map(({ args, fails, ...rest }): Case => ({
    ...rest,
    steps: [{ args, ...(fails === undefined ? {} : { fails }) }],
  }));

const bridges = await startBridges(executable);
const { ts, blood } = bridges;
let failed = await compareAll(bridges, cases);

// The same box again: a mixed box is then read without asking about the whole.
if (!only) {
  await setPack(bridges);
  for (const side of [ts, blood]) side.world.enter({ block: checker });
  for (let i = 0; i < 12; i++) {
    const counts = [];
    for (const side of [ts, blood]) {
      side.pack.clearLog();
      const { text: said } = await side.client.callTool("scan", text(cube24));
      const { data } = JSON.parse(said) as { data: { readCalls: number } };
      const asked = requests(side).filter((r) => r.includes("probeUniform"));
      counts.push([data.readCalls, asked.length]);
    }
    if (isDeepStrictEqual(counts[0], counts[1])) continue;
    failed++;
    console.log(`MISMATCH repeat ${i}: ${JSON.stringify(counts)}`);
  }
}

// Many scans at once, each of its own box, so that slices of all of them are mixed.
if (!only) {
  const boxes = Array.from({ length: 24 }, (_, i) =>
    box(p(i * 40, 60, 0), p(i * 40 + 6 + i, 60 + (i % 7) * 4, 25))
  );
  const all = await Promise.all(
    [ts, blood].map((side) => {
      side.world.enter({
        block: many,
        unloaded: (x) => x % 40 === 3 && x > 600,
      });
      return Promise.all(
        boxes.map(async (b) =>
          withoutHandles((await side.client.callTool("scan", text(b))).text)
        )
      );
    })
  );
  boxes.forEach((b, i) => {
    if (all[0]![i] === all[1]![i]) return;
    failed++;
    console.log(`MISMATCH at once: ${JSON.stringify(b)}`);
  });
  for (const side of [ts, blood])
    if (side.world.areas.size) {
      failed++;
      console.log(`MISMATCH at once: ${side.world.areas.size} areas left`);
    }
}
if (!(await bridges.stop())) failed++;
console.log(
  `${cases.length} cases, ${compared.pictures} pictures, ${compared.kept} kept results, ${failed} mismatches`
);
process.exit(failed ? 1 : 0);
