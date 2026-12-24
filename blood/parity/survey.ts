/**
 * Compares `survey`, `validate_site`, plans and snapshots of `scan` in both bridges, without
 * Minecraft. `scan.ts` compares `inspect` with bounds.
 *
 *     blood build -o bridge && bun parity/survey.ts [path/to/bridge] [--part=NAME] [--seed=1]
 *
 * Each bridge has its own fake pack in front of an identical fake world. The exact text of every
 * result, the pixels of every picture and the tasks of both packs must be equal, in order. The parts
 * are independent: `written`, `blocks`, `mutated`, `random1` to `random3`, `lost` and `expiry`.
 * Without `--part` they run side by side, in processes of their own. `--only=TEXT` runs the cases
 * with that in their name.
 *
 * There is no accepted difference apart from random handles and times, which the script checks.
 */
import assert from "node:assert/strict";
import type { Task } from "../../src/transport/pack-bridge.js";
import { bridgeExecutable, option } from "./harness.js";
import {
  air,
  block,
  type Block,
  breakOn,
  type Case,
  compareAll,
  compared,
  entity,
  ok,
  p,
  PLAYERS,
  random,
  refused,
  type Scene,
  startBridges,
  type Step,
  type Top,
} from "./scan-bridges.js";

type Json = Record<string, unknown>;
interface Box2 {
  min: { x: number; z: number };
  max: { x: number; z: number };
}

// --- Landscapes --------------------------------------------------------------

/** A number below `n` that depends only on the place and the seed. */
function noise(seed: number, x: number, z: number, n: number): number {
  let h = Math.imul(x + seed, 73856093) ^ Math.imul(z - seed, 19349663);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) % n;
}

const GROUND =
  "grass_block dirt sand stone gravel podzol snow_block moss_block".split(" ");
const WALLS =
  "oak_planks stone_bricks cobblestone white_concrete glass brick_block quartz_block copper_block smooth_stone".split(
    " "
  );
const PLANTS = "oak_leaves tallgrass cactus oak_log bamboo red_tulip".split(
  " "
);

type Style = "hills" | "flat" | "steps" | "noise" | "mixed";

/** Hills or plains with lakes, trees, houses, paths and lava. `block` agrees with `top`. */
function landscape(seed: number, style: Style): Scene {
  const top = (x: number, z: number): Top => {
    const wave = Math.sin((x + seed) / 9) * 5 + Math.cos((z - seed) / 7) * 4;
    const level =
      style === "hills"
        ? 66 + Math.floor(wave)
        : style === "steps"
          ? 64 + ((Math.floor(x / 6) + Math.floor(z / 9)) & 3)
          : style === "noise"
            ? 60 + noise(seed, x, z, 12)
            : 64;
    const [cx, cz] = [Math.floor(x / 16), Math.floor(z / 16)];
    const [dx, dz] = [x - cx * 16, z - cz * 16];
    const kind = noise(seed + 1, cx, cz, 5);
    const name = (list: string[], salt: number) =>
      `minecraft:${list[noise(seed + salt, cx, cz, list.length)]}`;
    const ground = name(GROUND, 2);
    const far = Math.max(Math.abs(dx - 7), Math.abs(dz - 8));
    if (kind === 1 && far < 3 + noise(seed, cx, cz, 4))
      return { y: 64 + 5 + (far & 1), blockName: name(WALLS, 3) };
    if (kind === 2 && dx % 5 < 3 && dz % 6 < 3)
      return {
        y: level + 5,
        blockName: name(PLANTS, 4),
        ...(noise(seed, x, z, 7)
          ? { groundY: level, groundBlock: "minecraft:dirt" }
          : {}),
      };
    if (kind === 3 && far < 5)
      return {
        y: 63,
        blockName: noise(seed, cx, cz, 4)
          ? "minecraft:water"
          : "minecraft:flowing_lava",
        groundY: 58 + far,
        groundBlock: "minecraft:sand",
      };
    if (style === "mixed" && noise(seed, x, z, 9) === 0)
      return { y: level + 1, blockName: name(WALLS, 5) };
    if (dx === 3 && style !== "noise")
      return { y: level, blockName: "minecraft:grass_path" };
    return { y: level, blockName: ground };
  };
  return { top, block: below(top) };
}

/** The blocks of a world with the given surface. */
const below =
  (top: NonNullable<Scene["top"]>) =>
  (x: number, y: number, z: number): Block => {
    const { y: high, blockName, groundY, groundBlock } = top(x, z);
    const states = {};
    if (y > high) return air;
    if (y === high) return { block: blockName, states };
    if (groundY === undefined)
      return y > high - 4 ? block("dirt") : block("stone");
    if (y > groundY) return blockName.includes("water") ? block("water") : air;
    return y === groundY ? { block: groundBlock!, states } : block("stone");
  };

/** A world drawn as text: one letter for each column, north up. */
function drawn(rows: string[], key: Record<string, Top | undefined>): Scene {
  const at = (x: number, z: number) => key[rows[z]?.[x] ?? " "];
  return {
    top: (x, z) => at(x, z) ?? { y: 60, blockName: "minecraft:grass_block" },
    unreadable: (x, _y, z) => at(x, z) === undefined && rows[z]?.[x] === " ",
  };
}

// --- Arguments ---------------------------------------------------------------

const box2 = (x: number, z: number, x2: number, z2: number): Box2 => ({
  min: { x, z },
  max: { x: x2, z: z2 },
});
const box3 = (a: ReturnType<typeof p>, b: ReturnType<typeof p>) => ({
  min: a,
  max: b,
});
const survey = (bounds: unknown, more: Json = {}): Json => ({
  action: "survey",
  bounds,
  ...more,
});
const around = (target: unknown, more: Json = {}): Json => ({
  action: "survey",
  target,
  ...more,
});
const text = { render: { format: "text" } };
const inspect = (bounds: unknown, more: Json = {}): Json => ({
  action: "inspect",
  bounds,
  ...more,
});
const again = (more: Json = {}): Json => ({
  action: "inspect",
  snapshot_id: "$SNAPSHOT",
  ...more,
});
const site = (bounds: unknown, more: Json = {}): Json => ({
  action: "validate_site",
  bounds,
  ...more,
});
const one = (
  name: string,
  args: unknown,
  scene: Scene = {},
  fails?: string
) => ({
  name,
  scene,
  steps: [{ args, ...(fails === undefined ? {} : { fails }) }],
});
const story = (name: string, scene: Scene, ...steps: Array<Json | Step>) => ({
  name,
  scene,
  steps: steps.map((s) => ("args" in s ? (s as Step) : { args: s })),
});

const hills = landscape(1, "hills");
const plain = landscape(5, "flat");
const small = box2(0, 0, 31, 31);
const GONE =
  "Snapshot unavailable or expired. Run survey or inspect with explicit bounds again.";

// --- Written cases -----------------------------------------------------------

const TERRAIN = ["top", "iso", "iso_se", "iso_sw", "iso_ne", "iso_nw"];
const footprint = { width: 5, depth: 4, height: 6 };
const reference = box3(p(12, 60, 12), p(17, 70, 18));

const surveys: Case[] = [
  one("a picture by default", survey(small), hills),
  one("text", survey(small, text), hills),
  one("one column", survey(box2(3, 4, 3, 4), text), hills),
  one("one column as a picture", survey(box2(3, 4, 3, 4)), hills),
  one("the most columns", survey(box2(-20, -30, 43, 33), text), hills),
  one("the most columns in a row", survey(box2(0, 0, 4095, 0), text), hills),
  one("the most columns in a file", survey(box2(9, -5, 9, 4090), text), hills),
  one(
    "one column too many",
    survey(box2(0, 0, 4096, 0)),
    hills,
    "Surface bounds exceed 4096 columns."
  ),
  one(
    "the whole world",
    survey(box2(-3e7, -3e7, 3e7, 3e7)),
    hills,
    "Surface bounds exceed 4096 columns."
  ),
  one("corners in any order", survey(box2(31, 0, 0, 31), text), hills),
  one(
    "the corner of the world",
    survey(box2(29999990, -3e7, 3e7, -29999990), text),
    hills
  ),
  one("65 columns, two to a character", survey(box2(0, 0, 64, 9), text), hills),
  one(
    "130 columns, three to a character",
    survey(box2(0, 0, 129, 30), text),
    hills
  ),
  ...TERRAIN.map((view) =>
    one(`view ${view}`, survey(small, { render: { views: [view] } }), plain)
  ),
  one(
    "four views, one twice",
    survey(small, {
      footprint,
      render: { views: ["iso_ne", "top", "iso_ne", "iso"], format: "image" },
    }),
    plain
  ),
  one(
    "a dimension",
    survey(small, { dimension: "minecraft:overworld" }),
    plain
  ),
  one("nothing but water", survey(small, text), {
    top: () => ({
      y: 62,
      blockName: "minecraft:water",
      groundY: 40,
      groundBlock: "minecraft:sand",
    }),
  }),
  one("bare air counts as unknown", survey(box2(0, 0, 9, 9), text), {
    top: (x) => ({
      y: 60 + x,
      blockName: x & 1 ? "minecraft:cave_air" : "minecraft:stone",
    }),
  }),
  one(
    "the lowest and the highest ground",
    survey(box2(0, 0, 9, 9), {
      ...text,
      footprint: { width: 2, depth: 2, height: 1 },
    }),
    {
      top: (x) => ({ y: x < 5 ? -64 : 319, blockName: "minecraft:bedrock" }),
    }
  ),
  one("more than 24 candidates", survey(box2(0, 0, 39, 39)), {
    top: (x, z) => ({
      y: 60 + ((x * z) & 1),
      blockName: `minecraft:${x % 4 === 1 && z % 5 === 2 ? (x & 8 ? "oak_planks" : "oak_leaves") : "stone"}`,
    }),
  }),
  one(
    "corners that touch, rings and holes",
    survey(box2(0, 0, 8, 6), { footprint: { width: 1, depth: 2, height: 9 } }),
    drawn(
      [
        "a.a...a..",
        ".a..aaa..",
        "a.a.a.a. ",
        "....aaa..",
        "bbb......",
        "b.b..cc b",
        "bbb..cc b",
      ],
      {
        a: { y: 66, blockName: "minecraft:bricks" },
        b: {
          y: 65,
          blockName: "minecraft:oak_leaves",
          groundY: 60,
          groundBlock: "minecraft:dirt",
        },
        c: {
          y: 59,
          blockName: "minecraft:water",
          groundY: 55,
          groundBlock: "minecraft:clay",
        },
      }
    )
  ),
];

const sites: Case[] = [
  one("a footprint", survey(small, { footprint, ...text }), plain),
  one("a footprint on a map", survey(small, { footprint }), plain),
  one(
    "a footprint of one",
    survey(small, { footprint: { width: 1, depth: 1, height: 1 }, ...text }),
    hills
  ),
  one(
    "the largest footprint",
    survey(box2(0, 0, 63, 63), {
      footprint: { width: 64, depth: 64, height: 128 },
      ...text,
    }),
    {
      top: () => ({ y: 70, blockName: "minecraft:grass_block" }),
    }
  ),
  one(
    "a footprint larger than the survey",
    survey(box2(0, 0, 9, 9), {
      footprint: { width: 11, depth: 2, height: 2 },
      ...text,
    }),
    plain
  ),
  one(
    "a footprint that would reach the sky",
    survey(box2(0, 0, 9, 9), {
      footprint: { width: 2, depth: 2, height: 128 },
      ...text,
    }),
    {
      top: (x) => ({ y: x < 5 ? 191 : 192, blockName: "minecraft:stone" }),
    }
  ),
  ...["north", "south", "east", "west", undefined].flatMap((side) =>
    [undefined, 0, 1, 6, 32].map((setback) =>
      one(
        `side ${side}, setback ${setback}`,
        survey(small, {
          footprint,
          reference,
          ...(side ? { side } : {}),
          ...(setback === undefined ? {} : { setback }),
          ...text,
        }),
        plain
      )
    )
  ),
  one(
    "a reference with its corners reversed",
    survey(small, {
      footprint,
      reference: { min: reference.max, max: reference.min },
      side: "east",
      ...text,
    }),
    plain
  ),
  one(
    "a huge reference",
    survey(small, {
      footprint,
      reference: box3(p(-3e7, -64, -3e7), p(3e7, 319, 3)),
      side: "south",
      ...text,
    }),
    plain
  ),
  one(
    "a reference without a footprint",
    survey(small, { reference, side: "west", ...text }),
    plain
  ),
  one(
    "a side without a reference",
    survey(small, { side: "north" }),
    plain,
    "side/setback require reference bounds."
  ),
  one(
    "a setback without a reference",
    survey(small, { footprint, setback: 0 }),
    plain,
    "side/setback require reference bounds."
  ),
];

const standing = (location: ReturnType<typeof p>, more = {}): Scene => ({
  ...hills,
  players: PLAYERS.map(() => ({ location, yaw: 37.5, ...more })),
});
const queried = (data: unknown): Scene => ({
  ...hills,
  reply: (task) => (task.type === "playerOp" ? { data } : undefined),
});
const here = { x: 5.25, y: 70, z: -3.75 };
const overworld = "minecraft:overworld";
const NO_DIMENSION =
  "Player dimension must be confirmed as minecraft:overworld. Supply Overworld coordinates or use a current behavior pack.";
const NO_LOCATION = "Player query did not return a valid same-tick location.";
const gaby = around({ player_name: "Gaby" }, text);
const targets: Case[] = [
  one("around a place", around({ x: 5, z: -9 }, text), hills),
  one(
    "around a place, radius 1",
    around({ x: 5, z: -9 }, { radius: 1, ...text }),
    hills
  ),
  one(
    "around a place, radius 31",
    around({ x: 5, z: -9 }, { radius: 31 }),
    hills
  ),
  one(
    "over the edge",
    around({ x: 29999990, z: 0 }),
    hills,
    "bounds.max.x must be between -30000000 and 30000000."
  ),
  one(
    "over two edges",
    around({ x: 29999990, z: -29999990 }),
    hills,
    "bounds.min.z must be between -30000000 and 30000000."
  ),
  ...PLAYERS.map((name) =>
    one(
      `around ${name}`,
      around({ player_name: name }, { radius: 9 }),
      standing(here)
    )
  ),
  one("a player on the text map", gaby, standing(here)),
  one("a player at whole coordinates", gaby, standing(p(5, 70, 5))),
  one(
    "a player in a cave",
    around({ player_name: "Gaby" }, { render: { views: ["iso", "top"] } }),
    standing(p(-7.5, 12, 3.3))
  ),
  one(
    "nobody of that name",
    around({ player_name: "gaby" }),
    hills,
    "Player 'gaby' is not online."
  ),
  one(
    "a player in the Nether",
    gaby,
    standing(here, { dimension: "minecraft:nether" }),
    NO_DIMENSION
  ),
  one(
    "no dimension",
    gaby,
    queried({ yRot: 1, xRot: 2, location: here }),
    NO_DIMENSION
  ),
  one(
    "no location",
    gaby,
    queried({ dimension: overworld, yRot: 0 }),
    NO_LOCATION
  ),
  one(
    "half a location",
    gaby,
    queried({ dimension: overworld, location: { x: 1, z: 2 } }),
    NO_LOCATION
  ),
  one(
    "a location of text",
    gaby,
    queried({ dimension: overworld, location: { ...here, y: "70" } }),
    NO_LOCATION
  ),
  one(
    "no yaw",
    around({ player_name: "Gaby" }, { radius: 5 }),
    queried({ dimension: overworld, location: here })
  ),
  one(
    "a location beyond numbers",
    gaby,
    queried({ dimension: overworld, location: { ...here, x: 1e300 } }),
    "bounds.min.x must be a safe integer."
  ),
  one(
    "a location beyond the world",
    gaby,
    queried({ dimension: overworld, location: { ...here, z: -4e7 } }),
    "bounds.min.z must be between -30000000 and 30000000."
  ),
  one(
    "no data",
    gaby,
    queried(null),
    "PACK_DATA_UNAVAILABLE: Missing native result data"
  ),
  one(
    "a refused query",
    gaby,
    {
      ...hills,
      reply: (task) =>
        task.type === "playerOp"
          ? { statusCode: -1, statusMessage: "Player not found: Gaby" }
          : undefined,
    },
    "Player not found: Gaby\n\n💡 Use player tool with action=list_all_players to see currently online players."
  ),
  one(
    "the player's own entity is left out",
    around({ player_name: "Gaby" }, { radius: 8 }),
    {
      ...standing(here),
      entities: [
        entity("minecraft:player", p(5.25, 70, -3.75), { nameTag: "Gaby" }),
        entity("minecraft:player", p(5.7, 71.9, -3.3), { nameTag: "near" }),
        entity("minecraft:player", p(5.75, 70, -3.75), {
          nameTag: "half a block away",
        }),
        entity("minecraft:player", p(5.25, 72, -3.75), { nameTag: "above" }),
        entity("minecraft:cow", p(5.25, 70, -3.75)),
        entity("minecraft:pig", p(100, 70, 0)),
        entity("minecraft:bat", p(3, 20, 0)),
      ],
    }
  ),
];

/** Changes the nth answer to a read of the surface. */
const spoil =
  (
    when: (
      task: Task & { compact?: boolean; offset?: number },
      nth: number
    ) => boolean,
    change: (data: Json) => unknown
  ): Scene["tamper"] =>
  (task, nth, answer) => {
    if (task.op !== "heightmap" || !when(task, nth)) return undefined;
    const data = structuredClone(answer.data) as Json;
    return { ...answer, data: change(data) ?? data };
  };
const firstSlice = (task: { offset?: number }, nth: number) =>
  task.offset === 0 && nth === 1;
type Palette = Array<Json | null>;
const wide = box2(0, 0, 49, 49);
const isFar = (x: number) => x >= 20;
const reads: Case[] = [
  one("nothing is loaded", survey(wide, text), {
    ...hills,
    unloaded: () => true,
  }),
  one("nothing ever loads", survey(small, text), {
    ...hills,
    unloaded: () => true,
    slowness: 99,
  }),
  one("nothing can be read", survey(small), {
    ...hills,
    unreadable: () => true,
  }),
  one("one half is not loaded", survey(wide, { footprint, ...text }), {
    ...plain,
    unloaded: isFar,
  }),
  one("slices are not loaded", survey(box2(0, 0, 63, 63), text), {
    ...hills,
    unloaded: (_x, _y, z) => z >= 16 && z < 40,
  }),
  one("slow to load", survey(wide, text), {
    ...hills,
    unloaded: isFar,
    slowness: 1,
  }),
  one("holes that stay", survey(wide, { footprint }), {
    ...plain,
    unreadable: (x, _y, z) => (x * z) % 13 === 5,
  }),
  one("no ticking area left", survey(wide, text), {
    ...hills,
    unloaded: isFar,
    refuseAreas: true,
  }),
  one("a slice refused once", survey(wide, text), {
    ...hills,
    tamper: (t, n) => (t.offset === 512 && n === 1 ? refused(t.id) : undefined),
  }),
  one("the first slice refused once", survey(wide, text), {
    ...hills,
    tamper: (t, n) => (firstSlice(t, n) ? refused(t.id) : undefined),
  }),
  one("every slice refused", survey(wide, text), {
    ...hills,
    tamper: (t) => (t.compact ? refused(t.id) : undefined),
  }),
  one("every read refused", survey(wide, text), {
    ...hills,
    tamper: (t) => (t.op === "heightmap" ? refused(t.id) : undefined),
  }),
  one("a slice that got lost", survey(wide, text), {
    ...hills,
    tamper: (t, n, a) =>
      firstSlice(t, n) ? { ...a, detailUnavailable: true } : undefined,
  }),
  ...Object.entries<(data: Json) => unknown>({
    "another offset": (d) => ({ ...d, offset: 1 }),
    "another count": (d) => ({ ...d, count: 511 }),
    "too few columns": (d) => void (d["indices"] as unknown[]).pop(),
    "a palette that is too long": (d) => ({
      ...d,
      palette: Array(513).fill(null),
    }),
    "no palette": (d) => ({ ...d, palette: undefined }),
    "indices of text": (d) => ({ ...d, indices: "0" }),
    "no data": () => null,
    "a list": () => [],
    "an empty palette with columns": (d) => ({ ...d, palette: [] }),
    "odd indices": (d) =>
      void (d["indices"] as unknown[]).splice(
        3,
        6,
        999,
        -5,
        0.5,
        "0",
        null,
        true
      ),
  }).map(([name, change]) =>
    one(`a slice with ${name}`, survey(small, text), {
      ...hills,
      tamper: spoil(firstSlice, change),
    })
  ),
  ...Object.entries<(entry: Json) => unknown>({
    "a name without a colon": (e) => ({ ...e, blockName: "stone" }),
    "no name": (e) => ({ ...e, blockName: null }),
    "a height of text": (e) => ({ ...e, y: "64" }),
    "half a height": (e) => ({ ...e, y: 64.5 }),
    "a height below the world": (e) => ({ ...e, y: -65 }),
    "a height above the world": (e) => ({ ...e, y: 320 }),
    "loaded false": (e) => ({ ...e, loaded: false }),
    "loaded null": (e) => ({ ...e, loaded: null }),
    "loaded true": (e) => ({ ...e, loaded: true, unloaded: false }),
    "unloaded true": (e) => ({ ...e, unloaded: true }),
    "ground above it": (e) => ({
      ...e,
      groundY: 300,
      groundBlock: "minecraft:dirt",
    }),
    "ground below the world": (e) => ({
      ...e,
      groundY: -65,
      groundBlock: "minecraft:dirt",
    }),
    "ground without a block": (e) => ({
      ...e,
      groundY: 50,
      groundBlock: undefined,
    }),
    "ground with a bad block": (e) => ({
      ...e,
      groundY: 50,
      groundBlock: "Dirt",
    }),
    "deep ground": (e) => ({ ...e, groundY: -64, groundBlock: "a:b/c" }),
    nothing: () => null,
  }).map(([name, change]) =>
    one(`an entry with ${name}`, survey(small, text), {
      ...hills,
      tamper: spoil(firstSlice, (d) => {
        const palette = d["palette"] as Palette;
        for (const i of [0, 2]) palette[i] = change(palette[i]!) as Json;
      }),
    })
  ),
  one(
    "single columns answered twice, wrongly and out of place",
    survey(wide, text),
    {
      ...hills,
      unloaded: isFar,
      tamper: spoil(
        (t, n) => !t.compact && n === 1,
        (d) => {
          const columns = d["columns"] as Json[];
          const [a, b, c, e] = columns;
          columns.push({ ...a, blockName: "minecraft:bricks" }, { ...b });
          columns.push({ ...a, x: 999 }, { blockName: "minecraft:bricks" });
          Object.assign(c!, { loaded: "yes" });
          Object.assign(e!, { groundY: 20, groundBlock: "minecraft:dirt" });
          columns.reverse();
        }
      ),
    }
  ),
  ...(
    [
      ["no compact reads", { compactReads: false }],
      ["no readiness probe", { regionReadiness: false }],
      ["neither", { compactReads: false, regionReadiness: false }],
    ] as const
  ).flatMap(([name, pack]): Case[] => [
    { ...one(name, survey(wide, text), hills), pack },
    {
      ...one(`${name}, one half not loaded`, survey(wide, text), {
        ...hills,
        unloaded: isFar,
      }),
      pack,
    },
    {
      ...one(`${name}, one column not loaded`, survey(small, text), {
        ...hills,
        unloaded: (x, _y, z) => x === 9 && z === 9,
      }),
      pack,
    },
  ]),
];

const crowd = (count: number, kinds: number) =>
  Array.from({ length: count }, (_, i) =>
    entity(`minecraft:kind_${i % kinds}`, p((i % 30) + 0.5, 66, (i * 7) % 30))
  );
const VOLUME_VIEWS = [...TERRAIN, "north", "south", "east", "west"];
const house: Scene["block"] = (x, y, z) => {
  if (y <= 60) return block(y === 60 ? "grass_block" : "dirt");
  if (x < 1 || x > 6 || z < 1 || z > 6 || y > 65) return air;
  if (y === 65)
    return block("oak_slab", { "minecraft:vertical_half": "bottom" });
  const wall = x === 1 || x === 6 || z === 1 || z === 6;
  if (!wall) return x === 3 && z === 3 && y === 64 ? block("lantern") : air;
  if (z === 1 && x === 3 && y < 63)
    return block("wooden_door", { direction: 1 });
  return y === 63 && (x === 3 || z === 3)
    ? block("glass_pane")
    : block("oak_planks");
};
const home = box3(p(0, 58, 0), p(7, 68, 7));
const plans = { render: { format: "plans" } };
const views = (...list: string[]) => ({ render: { views: list } });
const candidates = (n: number, more: Json = {}) =>
  again({ candidate_id: `candidate-${n}`, ...more });
const snapshots: Case[] = [
  one("plans", inspect(home, plans), { block: house }),
  one(
    "plans with a cut",
    inspect(home, { render: { format: "plans", cut_y: 62 } }),
    { block: house }
  ),
  one(
    "plans with views",
    inspect(home, { render: { format: "plans", views: ["top"] } }),
    { block: house }
  ),
  one("plans of nothing", inspect(home, plans)),
  one("plans of ground", inspect(box3(p(0, 50, 0), p(9, 55, 9)), plans), {
    block: () => block("stone"),
  }),
  one("plans of one cell", inspect(box3(p(3, 61, 1), p(3, 61, 1)), plans), {
    block: house,
  }),
  one("plans with holes", inspect(home, plans), {
    block: house,
    unreadable: (x, y) => x === 2 && y > 60 && y !== 63,
  }),
  one(
    "plans, two cells to a character",
    inspect(box3(p(0, 58, 0), p(64, 68, 7)), plans),
    { block: house }
  ),
  one(
    "plans, three cells to a character",
    inspect(box3(p(0, 58, -40), p(7, 63, 90)), plans),
    { block: house }
  ),
  one("plans of a tower", inspect(box3(p(0, -64, 0), p(8, 319, 8)), plans), {
    block: (x, y) => (x === 4 ? block(y % 50 < 25 ? "glass" : "bricks") : air),
  }),
  one("large plans are kept", inspect(box3(p(0, 0, 0), p(31, 31, 31)), plans), {
    block: (x, y, z) => ((x * y + z) % 5 ? block("bricks") : air),
  }),
  story(
    "a volume again",
    { block: house, entities: crowd(9, 4) },
    inspect(home),
    again(),
    again(text),
    again(plans),
    again({ render: { format: "plans", cut_y: 61 } }),
    again({ render: { cut_y: 61, views: ["top", "iso_nw"] } }),
    ...VOLUME_VIEWS.map((view) => again(views(view)))
  ),
  story(
    "a cut outside a snapshot",
    { block: house },
    inspect(home),
    {
      args: again({ render: { cut_y: 57 } }),
      fails: "cut_y must be within the observed volume.",
    },
    again()
  ),
  story(
    "a scan with a bad cut is kept all the same",
    { block: house },
    {
      args: inspect(home, { render: { cut_y: 200 } }),
      fails: "cut_y must be within the observed volume.",
    },
    inspect(home, text)
  ),
  story(
    "the ground again",
    { ...plain, entities: crowd(70, 14) },
    survey(small, { footprint, ...text }),
    again(),
    again(text),
    again(views("top", "iso", "iso_sw", "iso_ne")),
    again(views("iso_nw"))
  ),
  story(
    "the ground around a player again",
    standing(here),
    around({ player_name: "Gaby" }),
    again(text),
    again(views("iso", "top"))
  ),
  story(
    "what the ground cannot show",
    plain,
    survey(small, text),
    ...[
      plans,
      { render: { cut_y: 64 } },
      { render: { format: "text", cut_y: 64, views: ["north"] } },
    ].map((more) => ({
      args: again(more),
      fails:
        "Surface snapshots support terrain images/text only. Pass candidate_id or explicit volume bounds for plans/cutaways.",
    })),
    ...["north", "south", "east", "west"].map((view) => ({
      args: again(views("top", view)),
      fails: "Surface snapshots support only top and iso views.",
    })),
    {
      args: again({ render: { format: "text", views: ["east"] } }),
      fails: "Surface snapshots support only top and iso views.",
    }
  ),
  story(
    "candidates",
    landscape(9, "mixed"),
    survey(small, text),
    ...[1, 2, 3, 4, 5].flatMap((n) => [
      { args: { ...candidates(n, plans), snapshot_id: "$FIRST" } },
      { args: { ...candidates(n, text), snapshot_id: "$FIRST" } },
    ])
  ),
  story(
    "a candidate as a picture, and that volume again",
    landscape(9, "mixed"),
    survey(small, text),
    candidates(1, { render: { views: ["iso", "north"] } }),
    again(plans)
  ),
  story(
    "candidates that are not there",
    plain,
    survey(small, text),
    ...["candidate-0", "candidate-99", "1", "Candidate-1"].map(
      (candidate_id) => ({
        args: again({ candidate_id }),
        fails: "Unknown candidate_id for this survey snapshot.",
      })
    )
  ),
  story("a candidate of a volume", { block: house }, inspect(home, text), {
    args: candidates(1),
    fails: "candidate_id requires a survey snapshot.",
  }),
  story(
    "a candidate that is too large",
    { top: (_x, z) => ({ y: 60 + (z >> 1), blockName: "minecraft:stone" }) },
    survey(box2(0, 0, 39, 39), text),
    { args: candidates(1, text), fails: "Volume bounds exceed 32768 cells." }
  ),
  story(
    "a candidate at the edge of the world",
    { top: () => ({ y: 60, blockName: "minecraft:stone" }) },
    survey(box2(29999995, 0, 3e7, 3), text),
    {
      args: candidates(1, text),
      fails: "bounds.max.x must be between -30000000 and 30000000.",
    }
  ),
  story(
    "candidates at the top and at the bottom",
    {
      top: (x) => ({
        y: x < 4 ? -60 : 319,
        blockName: `minecraft:${x < 4 ? "bricks" : "oak_planks"}`,
      }),
    },
    survey(box2(0, 0, 5, 3), text),
    candidates(1, text),
    { args: { ...candidates(2, text), snapshot_id: "$FIRST" } }
  ),
  story(
    "a candidate over deep water",
    {
      top: (x) => ({
        y: 60,
        blockName: `minecraft:${x < 4 ? "water" : "stone"}`,
        ...(x < 4 ? { groundY: 20 + x, groundBlock: "minecraft:sand" } : {}),
      }),
    },
    survey(box2(0, 0, 5, 3), text),
    candidates(1, text),
    { args: { ...candidates(2, text), snapshot_id: "$FIRST" } }
  ),
  story(
    "a snapshot of another controller",
    { block: house },
    inspect(home, text),
    { args: again(), stranger: true, fails: GONE },
    again(text)
  ),
  story(
    "a survey of another controller",
    plain,
    { args: survey(small, text), stranger: true },
    { args: again(text), fails: GONE },
    { args: candidates(1), fails: GONE },
    { args: again(text), stranger: true }
  ),
  story(
    "a snapshot from before the pack left",
    { block: house },
    inspect(home, text),
    { args: again(), reconnect: true, fails: GONE },
    inspect(home, text),
    again(text)
  ),
  story(
    "no such snapshot",
    {},
    { args: again({ snapshot_id: "x" }), fails: GONE },
    { args: again({ snapshot_id: "x", candidate_id: "y" }), fails: GONE }
  ),
  story(
    "the seventeenth snapshot pushes the first out",
    { block: house },
    ...Array.from({ length: 16 }, () => inspect(home, text)),
    { args: again({ snapshot_id: "$FIRST", ...text }) },
    inspect(home, text),
    { args: again({ snapshot_id: "$FIRST" }), fails: GONE },
    again(text)
  ),
  story(
    "four large snapshots leave no room for a fifth",
    { block: () => block("stone") },
    ...Array.from({ length: 4 }, () =>
      inspect(box3(p(0, 0, 0), p(31, 31, 31)), text)
    ),
    again({ snapshot_id: "$FIRST", ...text }),
    inspect(box3(p(0, 0, 0), p(0, 0, 0)), text),
    { args: again({ snapshot_id: "$FIRST" }), fails: GONE },
    again(text)
  ),
];

const lot = box3(p(4, 65, 4), p(9, 70, 9));
const lawn: Scene = {
  block: (_x, y) => (y > 64 ? air : block(y === 64 ? "grass_block" : "dirt")),
};
const checks: Case[] = [
  one("a clear site", site(lot), lawn),
  ...[0, 1, 5, 8].map((clearance) =>
    one(
      `clearance ${clearance}`,
      site(lot, { clearance, dimension: overworld }),
      lawn
    )
  ),
  one(
    "corners in any order",
    site({ min: lot.max, max: lot.min }, { clearance: 2 }),
    lawn
  ),
  one("a site in the ground", site(box3(p(4, 60, 4), p(9, 70, 9))), lawn),
  one("a site in the air", site(box3(p(4, 68, 4), p(9, 70, 9))), lawn),
  one("one block in the way", site(lot, { clearance: 3 }), {
    block: (x, y, z) =>
      x === 1 && y === 73 && z === 12
        ? { block: "my:thing", states: { a: 1 } }
        : lawn.block!(x, y, z),
  }),
  one("a hole in the ground", site(lot), {
    block: (x, y, z) => (x === 5 && z === 6 ? air : lawn.block!(x, y, z)),
  }),
  one("three kinds of air", site(lot), {
    block: (x, y, z) =>
      y > 64
        ? block(["air", "cave_air", "void_air"][(x + z) % 3]!)
        : lawn.block!(x, y, z),
  }),
  one("nothing is loaded", site(lot, { clearance: 1 }), {
    ...lawn,
    unloaded: () => true,
  }),
  one("nothing can be read", site(lot, { clearance: 1 }), {
    ...lawn,
    unreadable: () => true,
  }),
  one("some cells are unknown", site(lot, { clearance: 1 }), {
    ...lawn,
    unreadable: (x, y, z) => (x * y + z) % 7 === 3,
  }),
  one("unknown cells and a wall", site(lot, { clearance: 1 }), {
    block: (x, y, z) => (x === 9 ? block("bricks") : lawn.block!(x, y, z)),
    unreadable: (x) => x === 4,
  }),
  one(
    "margin below the clearance does not count",
    site(lot, { clearance: 4 }),
    { ...lawn, unreadable: (x, y) => y === 64 && x < 4 }
  ),
  one(
    "the bottom of the world",
    site(box3(p(0, -64, 0), p(3, -60, 3))),
    lawn,
    "site read bounds.min.y must be an integer between -64 and 319."
  ),
  one("just above the bottom", site(box3(p(0, -63, 0), p(3, -60, 3))), {}),
  one("the top of the world", site(box3(p(0, 310, 0), p(3, 319, 3))), {}),
  one(
    "clearance above the world",
    site(box3(p(0, 310, 0), p(3, 319, 3)), { clearance: 1 }),
    {},
    "site read bounds.max.y must be an integer between -64 and 319."
  ),
  one(
    "clearance beside the world",
    site(box3(p(-3e7, 0, 0), p(-29999999, 3, 3)), { clearance: 1 }),
    {},
    "site read bounds.min.x must be an integer between -30000000 and 30000000."
  ),
  one(
    "clearance beside the world, z",
    site(box3(p(0, 0, 29999999), p(3, 3, 3e7)), { clearance: 2 }),
    {},
    "site read bounds.max.z must be an integer between -30000000 and 30000000."
  ),
  one(
    "a site that is too large",
    site(box3(p(0, 0, 0), p(31, 32, 31))),
    {},
    "Volume bounds exceed 32768 cells."
  ),
  one(
    "a site that is too large with what is around it",
    site(box3(p(0, 0, 0), p(31, 31, 31))),
    {},
    "Site check requires 33792 cells; limit is 32768. Reduce the envelope or clearance."
  ),
  one("the largest site", site(box3(p(0, 1, 0), p(31, 31, 31))), lawn),
  ...[
    [box3(p(10, 0, 4), p(12, 9, 9)), 0],
    [box3(p(10, 0, 4), p(12, 9, 9)), 1],
    [box3(p(11, 0, 11), p(12, 9, 19)), 1],
    [box3(p(11, 0, 12), p(12, 9, 19)), 2],
    [box3(p(12, 0, 0), p(12, 9, 0)), 2],
    [box3(p(0, -64, 0), p(3, 319, 3)), 0],
    [box3(p(9, 200, 9), p(9, 201, 9)), undefined],
    [box3(p(3e7, 0, 3e7), p(-3e7, 0, -3e7)), 32],
    [box3(p(-28, 0, 0), p(-29, 0, 0)), 32],
  ].map(([other, setback], i) =>
    one(
      `keeping away ${i}`,
      site(lot, {
        exclude: [other],
        ...(setback === undefined ? {} : { setback }),
      }),
      lawn
    )
  ),
  one(
    "keeping away from 32 boxes",
    site(lot, {
      exclude: Array.from({ length: 32 }, (_, i) =>
        box3(p(i, 0, i), p(i, 1, i))
      ),
      setback: 2,
    }),
    lawn
  ),
  one("a setback alone", site(lot, { setback: 32, exclude: [] }), lawn),
  story(
    "a check keeps no snapshot",
    lawn,
    inspect(home, text),
    site(lot),
    again(text)
  ),
];

// --- Blocks ------------------------------------------------------------------

/** Every name and part of a name that the analysis looks for, whole and as parts of others. */
const NAMES =
  `stone granite diorite andesite deepslate tuff calcite grass_block dirt coarse_dirt rooted_dirt podzol mycelium
  moss_block sand red_sand gravel clay bedrock netherrack end_stone snow_block ice packed_ice blue_ice cobblestone
  mossy_cobblestone smooth_stone stone_bricks mossy_stone_bricks cracked_stone_bricks chiseled_stone_bricks
  polished_granite polished_diorite polished_andesite polished_tuff polished_deepslate cobbled_deepslate deepslate_tiles
  blackstone polished_blackstone basalt polished_basalt smooth_basalt obsidian crying_obsidian sandstone red_sandstone
  cut_sandstone cut_red_sandstone smooth_sandstone smooth_red_sandstone glass tinted_glass glowstone sea_lantern
  prismarine dark_prismarine purpur_block purpur_pillar quartz_block quartz_pillar smooth_quartz coal_block iron_block
  gold_block diamond_block emerald_block lapis_block redstone_block netherite_block amethyst_block copper_block
  raw_iron_block raw_gold_block raw_copper_block packed_mud bamboo_block stripped_bamboo_block dried_kelp_block
  crimson_stem warped_stem stripped_crimson_stem stripped_warped_stem mushroom_stem oak_planks white_concrete
  white_concrete_powder brown_terracotta white_wool red_stained_glass oak_log oak_wood crimson_hyphae iron_ore ore
  planks bricks water flowing_water lava flowing_lava fire soul_fire magma powder_snow snow snow_layer campfire
  oak_leaves leaves leaves2 azalea_leaves_flowered log wood stem melon_stem hyphae oak_sapling sapling flower
  sunflower red_tulip tulip hanging_roots roots mangrove_roots vine cave_vines vines twisting_vines large_fern fern
  tallgrass short_grass grass deadbush sweet_berry_bush bush bamboo bamboo_planks cactus sugar_cane azalea
  flowering_azalea dandelion poppy oak_door iron_trapdoor stone_slab oak_stairs oak_fence fence_gate cobblestone_wall
  wall_banner wallpaper drywall lantern soul_lantern torch redstone_torch rail golden_rail chest ender_chest
  deepslate_tile_wall smooth_x cut_x glazed_x brick_block stonecutter_block mud grass_path hay_block crafting_table
  seagrass kelp chain barrier end_portal bell`
    .split(/\s+/)
    .map((name) => `minecraft:${name}`);
const CUSTOM =
  "my:stone my:oak_planks my:leaves a.b:x/leaves my-mod:water my:brick/wall x:log_ x:_log x:dirt".split(
    " "
  );

const chunk = <T>(list: T[], size: number) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) =>
    list.slice(i * size, (i + 1) * size)
  );
/** The names in groups of twelve: more candidates or issues than that would not all be shown. */
const blocks: Case[] = chunk([...NAMES, ...CUSTOM], 12).flatMap((names) => {
  // Unknown columns between them keep the candidates apart.
  const row: Scene = {
    top: (x) => ({ y: 64, blockName: names[x >> 1]! }),
    unreadable: (x) => (x & 1) === 1,
  };
  const columns = box2(0, 0, names.length * 2 - 2, 0);
  return [
    one(
      `as ground: ${names[0]}`,
      survey(columns, {
        footprint: { width: 1, depth: 1, height: 3 },
        ...text,
      }),
      row
    ),
    one(`side by side: ${names[0]}`, survey(box2(0, 0, names.length - 1, 1)), {
      top: (x, z) => ({ y: 64 + z, blockName: names[(x + z) % names.length]! }),
    }),
    one(
      `as a foundation: ${names[0]}`,
      site(box3(p(0, 65, 0), p(names.length - 1, 65, 0))),
      { block: (x, y) => (y === 64 ? { block: names[x]!, states: {} } : air) }
    ),
    one(
      `in the way: ${names[0]}`,
      site(box3(p(0, 65, 0), p(names.length - 1, 65, 0))),
      {
        block: (x, y) =>
          y === 65 ? { block: names[x]!, states: {} } : block("stone"),
      }
    ),
    one(
      `in a plan: ${names[0]}`,
      inspect(box3(p(0, 64, 0), p(names.length - 1, 64, 1)), plans),
      { block: (x) => ({ block: names[x]!, states: {} }) }
    ),
  ];
});

// --- Changed arguments -------------------------------------------------------

const templates: Json[] = [
  survey(small, {
    dimension: overworld,
    footprint,
    reference,
    side: "north",
    setback: 3,
    render: { views: ["top", "iso"], format: "text" },
  }),
  around({ x: 5, z: -9 }, { radius: 4, footprint, render: { format: "text" } }),
  around({ player_name: "Gaby" }, { radius: 4, ...text }),
  inspect(home, {
    dimension: overworld,
    render: { views: ["top"], cut_y: 61, format: "plans" },
  }),
  again({
    snapshot_id: "abc",
    candidate_id: "candidate-1",
    render: { format: "text", cut_y: 60 },
  }),
  site(lot, { clearance: 2, setback: 4, exclude: [reference, lot] }),
];
const VALUES: unknown[] = [
  null,
  true,
  false,
  0,
  1,
  -1,
  1.5,
  8,
  9,
  31,
  32,
  33,
  64,
  65,
  128,
  129,
  319,
  320,
  -64,
  -65,
  3e7,
  3e7 + 1,
  1e16,
  -1e300,
  "",
  "x",
  "text",
  "image",
  "plans",
  "top",
  "north",
  "iso",
  "survey",
  "inspect",
  "validate_site",
  overworld,
  "minecraft:nether",
  "Gaby",
  "é".repeat(128),
  "😀".repeat(129),
  [],
  {},
  [1],
  ["top"],
  ["top", "top"],
  ["top", "x"],
  ["north"],
  Array(5).fill("top"),
  { x: 1, z: 2 },
  { x: 1, y: 2, z: 3 },
  { min: { x: 0, z: 0 }, max: { x: 3, z: 3 } },
  lot,
  { player_name: "Gaby" },
  { player_name: "Gaby", x: 1 },
  Array(33).fill(lot),
  [lot, { min: 1 }],
];
const KEYS =
  "action dimension footprint reference side setback render bounds target radius snapshot_id candidate_id clearance exclude views format cut_y x y z min max width depth height player_name extra".split(
    " "
  );

function mutate(pick: (n: number) => number, given: Json): Json {
  const args = structuredClone(given);
  for (let i = pick(3); i >= 0; i--) {
    let at: Json = args;
    for (let depth = pick(4); depth > 0; depth--) {
      const inner = Object.values(at).filter(
        (v) => v !== null && typeof v === "object"
      );
      if (!inner.length) break;
      at = inner[pick(inner.length)] as Json;
    }
    const keys = Object.keys(at);
    const key =
      pick(3) || !keys.length
        ? KEYS[pick(KEYS.length)]!
        : keys[pick(keys.length)]!;
    const value = structuredClone(VALUES[pick(VALUES.length)]);
    const old = keys.length ? keys[pick(keys.length)]! : key;
    const what = pick(4);
    if (Array.isArray(at)) at.push(value);
    else if (what === 0) delete at[old];
    else if (what === 1) at[key] = value;
    else at[old] = value;
  }
  return args;
}
const mutated = (seed: number, count: number): Case[] =>
  Array.from({ length: count }, (_, i) => {
    const pick = random(seed * 7919 + i);
    return one(
      `changed ${i}`,
      mutate(pick, templates[pick(templates.length)]!),
      { ...plain, block: house }
    );
  });

// --- Random cases ------------------------------------------------------------

function randomCase(seed: number): Case {
  const pick = random(seed);
  const chance = (percent: number) => pick(100) < percent;
  const of = <T>(list: readonly T[]): T => list[pick(list.length)]!;
  const x = chance(8) ? 29_999_960 : pick(600) - 300;
  const z = chance(8) ? -3e7 : pick(600) - 300;
  const edge = of([3, 12, 30, 64, 64]);
  const ground = box2(x, z, Math.min(3e7, x + pick(edge)), z + pick(edge));
  const land = landscape(
    pick(1000),
    of(["hills", "flat", "flat", "steps", "noise", "mixed"])
  );
  const cut = x + pick(edge);
  const gap = pick(9);
  const missing: Scene["unloaded"] =
    gap === 0
      ? (a) => a >= cut
      : gap === 1
        ? (a, _y, c) => noise(seed, a, c, 30) === 0
        : gap === 2
          ? (_a, _y, c) => c >= z + 20
          : undefined;
  const scene: Scene = {
    ...land,
    ...(missing
      ? chance(40)
        ? { unreadable: missing }
        : { unloaded: missing }
      : {}),
    ...(chance(5) ? { slowness: 1 } : {}),
    players: PLAYERS.map(() => ({
      location: p(x + pick(300) / 10, 55 + pick(200) / 10, z + pick(300) / 10),
      yaw: pick(3600) / 10 - 180,
    })),
    entities: Array.from({ length: chance(40) ? pick(15) : 0 }, () =>
      entity(
        `minecraft:${of(["cow", "pig", "player", "zombie", "item", "villager_v2"])}`,
        p(x + pick(4000) / 100, 60 + pick(1500) / 100, z + pick(4000) / 100),
        {
          ...(chance(30) ? { nameTag: `N${pick(9)}` } : {}),
          // Blood's sine is exact and JavaScript's is not, which can move a line by a pixel.
          ...(chance(50)
            ? { visual: { yaw: of([0, 90, 180, -90]), baby: chance(20) } }
            : {}),
        }
      )
    ),
  };
  const spot = () => p(x + pick(edge), 60 + pick(12), z + pick(edge));
  const shape = (volume: boolean): Json => {
    const formats = volume
      ? ["text", "plans", "text", "image"]
      : ["text", "text", "image"];
    return chance(12)
      ? {}
      : {
          render: {
            ...(chance(85) ? { format: of(formats) } : {}),
            ...(chance(35)
              ? {
                  views: Array.from({ length: 1 + pick(3) }, () =>
                    of(volume ? VOLUME_VIEWS : TERRAIN)
                  ),
                }
              : {}),
            ...(volume && chance(20) ? { cut_y: 55 + pick(20) } : {}),
          },
        };
  };
  const wishes = {
    ...(chance(70)
      ? {
          footprint: {
            width: 1 + pick(9),
            depth: 1 + pick(9),
            height: 1 + pick(20),
          },
        }
      : {}),
    ...(chance(40)
      ? {
          reference: box3(spot(), spot()),
          ...(chance(60)
            ? { side: of(["north", "south", "east", "west"]) }
            : {}),
          ...(chance(60) ? { setback: pick(9) } : {}),
        }
      : {}),
  };
  const start = chance(70)
    ? survey(ground, { ...wishes, ...shape(false) })
    : around(chance(50) ? { player_name: of(PLAYERS) } : { x, z }, {
        ...(chance(80) ? { radius: 1 + pick(31) } : {}),
        ...wishes,
        ...shape(false),
      });
  const steps: Step[] = [{ args: start }];
  for (let i = pick(4); i > 0; i--) {
    const kind = pick(5);
    if (kind === 0)
      steps.push({ args: again({ snapshot_id: "$FIRST", ...shape(false) }) });
    if (kind === 1)
      steps.push({
        args: again({
          snapshot_id: "$FIRST",
          candidate_id: `candidate-${1 + pick(8)}`,
          ...shape(true),
        }),
      });
    if (kind === 2) steps.push({ args: again(shape(true)) });
    if (kind === 3)
      steps.push({
        args: site(box3(spot(), spot()), {
          clearance: pick(4),
          ...(chance(40)
            ? { exclude: [box3(spot(), spot())], setback: pick(5) }
            : {}),
        }),
      });
    if (kind === 4) {
      const [clearance, n] = [pick(3), pick(5)];
      steps.push({
        // A site that the survey proposed, if it did.
        args: ([first]: Json[]) => {
          const found = (first!["sites"] ?? []) as Array<{ bounds: unknown }>;
          return site(found[n % (found.length || 1)]?.bounds ?? lot, {
            clearance,
          });
        },
      });
    }
  }
  const pack = chance(15)
    ? {
        [of([
          "compactReads",
          "regionReadiness",
          "regionReads",
          "uniformRegions",
        ])]: false,
      }
    : undefined;
  return { name: `random ${seed}`, scene, steps, ...(pack ? { pack } : {}) };
}

// --- Lost answers and connections --------------------------------------------

const isOp = (op: string) => (task: Task) => "op" in task && task.op === op;
const changed = "World connection changed";
const silent = (when: (task: Task, nth: number) => boolean): Scene => ({
  ...hills,
  // The answer to a task that nobody knows is ignored.
  tamper: (task, nth) => (when(task, nth) ? ok("nobody", null) : undefined),
});
/** Lanes that each need a pair of bridges, because their cases take long. */
const lost: Case[][] = [
  [
    ...(["stop", "crash"] as const).flatMap((how) => [
      one(
        `${how} at the first slice`,
        survey(wide, text),
        { ...hills, before: breakOn(how, isOp("heightmap")) },
        changed
      ),
      one(
        `${how} at a later slice`,
        survey(wide, text),
        {
          ...hills,
          before: breakOn(
            how,
            (t) =>
              t.type === "blockQueryOp" &&
              t.op === "heightmap" &&
              t.offset === 1024
          ),
        },
        changed
      ),
      one(
        `${how} while loading`,
        survey(wide, text),
        { ...hills, unloaded: isFar, before: breakOn(how, isOp("loaded")) },
        changed
      ),
      one(
        `${how} while adding the area`,
        survey(wide, text),
        {
          ...hills,
          unloaded: isFar,
          before: breakOn(how, (t) => t.type === "cmd"),
        },
        changed
      ),
      story(
        `${how} at a candidate`,
        { ...plain, before: breakOn(how, isOp("scan_region")) },
        survey(small, text),
        { args: candidates(1, text), fails: changed }
      ),
    ]),
    // A pack that stops still sends the answer it was working on, which here may be the last one.
    one(
      "crash at the entities",
      survey(small, text),
      { ...hills, before: breakOn("crash", (t) => t.type === "entityOp") },
      changed
    ),
    one(
      "crash at a site",
      site(lot),
      { ...lawn, before: breakOn("crash", isOp("scan_region")) },
      changed
    ),
    one("crash at the player", gaby, {
      ...hills,
      before: breakOn("crash", (t) => t.type === "playerOp"),
    }),
    story(
      "a snapshot from before a crash",
      { ...plain, before: breakOn("crash", isOp("scan_region")) },
      survey(small, text),
      { args: candidates(1, text), fails: changed },
      { args: again(text), after: 100, fails: GONE }
    ),
  ],
  [
    one(
      "a slice without an answer",
      survey(wide, text),
      silent((t, n) => firstSlice(t as never, n))
    ),
  ],
  [
    one(
      "a later slice without an answer",
      survey(wide, text),
      silent((t, n) => (t as { offset?: number }).offset === 1024 && n === 1)
    ),
  ],
  [
    one("a site without an answer", site(lot, { clearance: 2 }), {
      ...lawn,
      tamper: (t, n) =>
        t.op === "scan_region" && n === 1 ? ok("nobody", null) : undefined,
    }),
  ],
  [
    one("a player without an answer", gaby, {
      ...hills,
      reply: (t) => (t.type === "playerOp" ? { id: "nobody" } : undefined),
    }),
  ],
  [
    one("entities without an answer", survey(small, text), {
      ...hills,
      reply: (t) => (t.type === "entityOp" ? { id: "nobody" } : undefined),
    }),
  ],
];
const expiry: Case[][] = [
  [
    story(
      "a volume expires",
      { block: house },
      inspect(home, text),
      { args: again(text), after: 26_000 },
      { args: again(), after: 5_000, fails: GONE }
    ),
  ],
  [
    story(
      "the ground expires, and looks do not renew it",
      plain,
      survey(small, text),
      again(),
      { args: candidates(1, text), after: 27_000 },
      { args: again({ snapshot_id: "$FIRST" }), after: 4_000, fails: GONE },
      again(text)
    ),
  ],
];

// --- Main --------------------------------------------------------------------

const executable = bridgeExecutable(
  process.argv.slice(2).find((a) => !a.startsWith("--"))
);
const seed = option("seed", 1);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7) ?? "";
const cases = (from: number) =>
  Array.from({ length: option("random", 120) }, (_, i) =>
    randomCase(seed * 1_000_000 + from * 10_000 + i)
  );
const PARTS: Record<string, () => Case[][]> = {
  written: () => [
    [...surveys, ...sites, ...targets],
    reads,
    [...snapshots, ...checks],
  ],
  blocks: () => [blocks],
  mutated: () => [mutated(seed, 500), mutated(seed + 5000, 500)],
  random1: () => [cases(1)],
  random2: () => [cases(2)],
  random3: () => [cases(3)],
  lost: () => lost,
  expiry: () => expiry,
};

const chosen = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
if (chosen) {
  assert(PARTS[chosen], `no part ${chosen}`);
  let failed = 0;
  let count = 0;
  const lanes = PARTS[chosen]!().map((lane) =>
    lane.filter((c) => c.name.includes(only))
  );
  // One pair after another, because a free port that one is about to use could go to the next.
  const pairs: Array<Awaited<ReturnType<typeof startBridges>> | undefined> = [];
  for (const lane of lanes)
    pairs.push(lane.length ? await startBridges(executable) : undefined);
  await Promise.all(
    lanes.map(async (lane, i) => {
      const bridges = pairs[i];
      if (!bridges) return;
      count += lane.length;
      const wrong = await compareAll(bridges, lane);
      const clean = await bridges.stop();
      // Lanes end while others wait, so nothing may wait within the sum.
      failed += wrong + (clean ? 0 : 1);
    })
  );
  console.log(
    `${chosen}, seed ${seed}: ${count} cases, ${compared.calls} calls, ${compared.pictures} pictures, ${compared.kept} kept results, ${failed} mismatches`
  );
  process.exit(failed ? 1 : 0);
}
const codes = await Promise.all(
  Object.keys(PARTS).map(async (part) => {
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        ...process.argv.slice(2),
        `--part=${part}`,
      ],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    console.log(`${out}${err}`.trimEnd());
    return code;
  })
);
process.exit(codes.every((code) => code === 0) ? 0 : 1);
