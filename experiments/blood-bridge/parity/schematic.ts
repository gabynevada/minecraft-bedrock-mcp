/**
 * Compares `schematic`, and `read` of `block_query`, with the TypeScript bridge, without Minecraft.
 *
 *     blood build -o bridge && bun parity/schematic.ts [path/to/bridge]
 *
 * The same calls go to both bridges, each with its own simulated pack and world. The tasks that the
 * packs receive, the results and the final worlds must be equal.
 *
 * `--part=written`, `--part=random` or `--part=slow` runs one part, `--only=TEXT` only the groups
 * with that in their name, and `--cases=1200 --seed=1` sets the random calls. Every accepted difference is in KNOWN with its reason, and one that no longer
 * shows up fails the part that should show it.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { Task, TaskResult } from "../../../src/transport/pack-bridge.js";
import { normalizeBlockId } from "../../../tests/helpers/fake-world.js";
import {
  call,
  type Capabilities,
  type Json,
  type JsonObject,
  type Pair,
  plainSchema,
  readRetained,
  reconnected,
  type Result,
  rpc,
  type Script,
  ScriptedWorld,
  type Side,
  startPair,
} from "./bridges.js";
import { randomFrom } from "./build-geometry.js";
import { option } from "./harness.js";

type States = Record<string, string | number | boolean>;

interface Case {
  /** `schematic` unless the arguments name an `op`. `"$CHECKPOINT"` stands for the newest handle. */
  args: JsonObject | string;
  /** `same` only requires that both bridges agree; generated cases use it. */
  expect: "success" | "failure" | "invalid" | "same";
  script?: Script;
  /** Makes a script for each bridge, when it has to remember something. */
  freshScript?: () => Script;
  /** Prepares the world before the call. */
  world?: (world: ScriptedWorld) => void;
  known?: keyof typeof KNOWN;
  /** Goes on in the world that the last call left. */
  keep?: boolean;
}

/** Changes both results until they should be equal. */
type Settle = (ts: Result, blood: Result, side: Side) => Promise<void> | void;

const KNOWN = {
  noReceipt: {
    part: "slow",
    reason:
      "Blood keeps no operation receipts and cannot name one, so only the reason for a missing answer is worded differently.",
    settle: (ts, blood) => {
      const left =
        /(?:Task timed out \(10000ms\); outcome unknown: \w+|Pack disconnected: [\w ]+)\. Reconcile receipt: minecraft:\/\/operations\/[\w-]+/g;
      const right =
        /(?:The pack did not answer in time|The pack disconnected)\. The effect is unknown\./g;
      for (const [result, words] of [
        [ts, left],
        [blood, right],
      ] as const) {
        const text = JSON.stringify(result.envelope);
        assert.match(text, words);
        result.envelope = JSON.parse(
          text.replaceAll(words, "NO ANSWER")
        ) as JsonObject;
      }
    },
  },
  largeResultInline: {
    part: "written",
    reason:
      "Blood has no MCP resources, so it sends results over 32 KB inline. The retained TypeScript result must hold the same data.",
    settle: async (ts, blood, side) => {
      const delivery = ts.envelope!["delivery"] as JsonObject;
      assert.equal(delivery["data"], "resource");
      assert.equal(ts.envelope!["data"], undefined);
      assert(Buffer.byteLength(JSON.stringify(blood.envelope)) > 32_768);
      ts.envelope = await readRetained(side, delivery["uri"] as string);
    },
  },
  halfCharacter: {
    part: "written",
    reason:
      "A JavaScript string may hold half of a surrogate pair. Blood's strings are always valid Unicode, so it reads U+FFFD instead.",
    settle: (ts, blood) => {
      const text = JSON.stringify(ts);
      assert(text.includes("\\ud800") && JSON.stringify(blood).includes("�"));
      Object.assign(ts, JSON.parse(text.replaceAll(/\\+ud800/g, "�")));
    },
  },
} satisfies Record<string, { part: string; reason: string; settle: Settle }>;

/** Differences outside the results of calls. */
const OTHER_DIFFERENCES = [
  "Ticking-area names differ. The script checks that each bridge removes what it added.",
  "Checkpoint handles are random. Each must be a new version 4 UUID, and is used in later calls.",
  "Capture and expiry times differ. The script checks that they are in order and close to now.",
];

// ── The world ──────────────────────────────────────────────────────────────

/** The usual states of the blocks that the script places. No other block exists. */
const REGISTRY: Record<string, States> = {
  "minecraft:stone": {},
  "minecraft:dirt": {},
  "minecraft:glass": {},
  "minecraft:gold_block": {},
  "minecraft:air": {},
  "minecraft:cave_air": {},
  "minecraft:oak_log": { pillar_axis: "y" },
  "minecraft:oak_stairs": {
    weirdo_direction: 0,
    upside_down_bit: false,
    "minecraft:corner": "none",
  },
  // Two names for one state, as in the game, and blocks with only the new one.
  "minecraft:oak_slab": {
    "minecraft:vertical_half": "bottom",
    top_slot_bit: false,
  },
  "minecraft:chest": {
    "minecraft:cardinal_direction": "north",
    facing_direction: 2,
  },
  "minecraft:new_slab": { "minecraft:vertical_half": "bottom" },
  "minecraft:new_chest": { "minecraft:cardinal_direction": "north" },
  "minecraft:fence_gate": {
    "minecraft:cardinal_direction": "south",
    in_wall_bit: false,
    open_bit: false,
    direction: 0,
  },
  "minecraft:unpowered_repeater": {
    "minecraft:cardinal_direction": "south",
    locked: false,
    repeater_delay: 0,
    direction: 0,
  },
  // Its usual names already disagree, so neither explains the other.
  "minecraft:odd_slab": {
    "minecraft:vertical_half": "top",
    top_slot_bit: false,
  },
  "minecraft:observer": {
    "minecraft:facing_direction": "down",
    powered_bit: false,
    facing_direction: 0,
  },
  "minecraft:barrel": { facing_direction: 0, open_bit: false },
  // Direction 0 means east.
  "minecraft:iron_door": {
    upper_block_bit: false,
    open_bit: false,
    door_hinge_bit: false,
    direction: 0,
  },
  // Here it means south, as the usual pair says.
  "minecraft:oak_door": {
    upper_block_bit: false,
    open_bit: false,
    door_hinge_bit: false,
    direction: 0,
    "minecraft:cardinal_direction": "south",
  },
  "minecraft:red_bed": { head_piece_bit: false, direction: 0 },
  "minecraft:rail": { rail_direction: 0 },
  "minecraft:odd_axis": { pillar_axis: "w" },
  "minecraft:odd_door": { door_hinge_bit: "left" },
  "minecraft:typed": { stone_slab_type: "a", wood_type: 3 },
  "minecraft:counted": { "10": 1, b_a: 1, "2": 1, b1: 1, "b:a": 1, B1: 1 },
  "custom:lamp": { lit: true },
};

class BlockWorld extends ScriptedWorld {
  override executeTask(task: Task): TaskResult {
    // The usual answers come from here, and a script may still replace them.
    const { script } = this;
    this.script = (t, n) => script?.(t, n) ?? this.describe(t);
    try {
      return super.executeTask(task);
    } finally {
      this.script = script;
    }
  }
  private describe(task: Task): Partial<TaskResult> | undefined {
    if (task.type !== "blockQueryOp") return undefined;
    if (task.op === "describe") {
      const states = REGISTRY[task.blockType!];
      return states
        ? { data: { block: task.blockType, example: { states } } }
        : { statusCode: -1, statusMessage: "Unknown block" };
    }
    if (task.op !== "defaults") return undefined;
    const rows = task.blockTypes!.map((block) => ({
      block,
      states: REGISTRY[block],
    }));
    return rows.every((row) => row.states)
      ? { data: { defaults: rows } }
      : { statusCode: -1, statusMessage: "Unknown block" };
  }
}

// ── Results ────────────────────────────────────────────────────────────────

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const handles = new WeakMap<Side, string[]>();

/** Checks what is different on every call and puts a fixed text in its place. */
function settleTimes(side: Side, result: Result, started: number): void {
  const data = result.envelope?.["data"] as JsonObject | undefined;
  if (!data) return;
  const now = Date.now();
  const capture = data["capture"] as Record<string, number> | undefined;
  if (capture) {
    assert(started <= capture["startedAt"]!, "capture starts too early");
    assert(capture["startedAt"]! <= capture["completedAt"]!);
    assert(capture["completedAt"]! <= now, "capture ends too late");
    data["capture"] = "TIMES";
  }
  const id = data["checkpoint_id"];
  if (typeof id === "string") {
    const known = handles.get(side) ?? [];
    handles.set(side, known);
    if (data["tracked_baseline"] === "captured") {
      assert.match(id, UUID);
      assert(!known.includes(id), "a handle came up twice");
      known.push(id);
    }
    assert.equal(id, known.at(-1), "wrong handle");
    data["checkpoint_id"] = "CHECKPOINT";
  }
  if (typeof data["expires_at"] === "number") {
    const seconds = (data["expires_at"] - now) / 1000;
    data["expires_at"] = Math.ceil(seconds / 10) * 10;
  }
}

async function run(side: Side, c: Case): Promise<Result> {
  let args = typeof c.args === "string" ? c.args : JSON.stringify(c.args);
  args = args.replaceAll("$CHECKPOINT", handles.get(side)?.at(-1) ?? "none");
  const tool = args.startsWith('{"op"') ? "block_query" : "schematic";
  // `call` empties the world first, unless told otherwise.
  if (c.keep) await reconnected(side);
  else side.world.begin(undefined);
  c.world?.(side.world);
  const started = Date.now();
  const result = await call(
    side,
    tool,
    args,
    c.freshScript?.() ?? c.script,
    true
  );
  if (!result.envelope?.["delivery"]) settleTimes(side, result, started);
  return result;
}

// ── Written cases ──────────────────────────────────────────────────────────

const ok = (args: Case["args"], more: Partial<Case> = {}): Case => ({
  args,
  expect: "success",
  ...more,
});
const fails = (args: Case["args"], more: Partial<Case> = {}): Case => ({
  args,
  expect: "failure",
  ...more,
});
const invalid = (...list: Case["args"][]): Case[] =>
  list.map((args) => ({ args, expect: "invalid" }));

type Corner = [x: number, y: number, z: number];
const at = ([x, y, z]: Corner) => ({ x, y, z });
const bounds = (min: Corner, max: Corner) => ({ min: at(min), max: at(max) });
const box = (a: Corner, b: Corner, block: string, states?: States) => ({
  ...at(a),
  x2: b[0],
  y2: b[1],
  z2: b[2],
  block,
  ...(states ? { states } : {}),
});
const cell = (p: Corner, block: string, states?: States) => ({
  ...at(p),
  block,
  ...(states ? { states } : {}),
});
const place = (regions: JsonObject[], more: JsonObject = {}): JsonObject => ({
  regions,
  ...more,
});
const plan = (args: JsonObject): JsonObject => ({ action: "plan", ...args });
/** Both the plan and the placement. */
const both = (args: JsonObject, more: Partial<Case> = {}): Case[] => [
  ok(plan(args), more),
  ok(args, more),
];
const TURNS: JsonObject[] = [0, 90, 180, 270].flatMap((rotation) => [
  { rotation },
  { rotation, mirror: "x" },
  { mirror: "z", rotation },
]);

/** An L of stone, a floor with a hole, and logs that lie. */
const HOUSE = [
  box([0, 64, 0], [6, 64, 4], "stone"),
  box([1, 64, 1], [2, 64, 3], "air"),
  box([0, 65, 0], [0, 68, 4], "oak_log", { pillar_axis: "z" }),
  box([0, 65, 0], [6, 65, 0], "minecraft:glass"),
  cell([6, 65, 0], "oak_stairs", { weirdo_direction: 2 }),
];
/** Every block that a turn has to understand. */
const FURNITURE = [
  cell([0, 64, 0], "oak_stairs", {
    weirdo_direction: 1,
    "minecraft:corner": "inner_left",
  }),
  cell([1, 64, 0], "chest", { "minecraft:cardinal_direction": "west" }),
  cell([2, 64, 0], "observer", { "minecraft:facing_direction": "east" }),
  cell([3, 64, 0], "observer", { "minecraft:facing_direction": "up" }),
  cell([4, 64, 0], "barrel", { facing_direction: 4 }),
  cell([5, 65, 0], "iron_door", { direction: 1, upper_block_bit: true }),
  cell([5, 64, 0], "iron_door", { direction: 1 }),
  cell([6, 65, 0], "oak_door", {
    "minecraft:cardinal_direction": "west",
    upper_block_bit: true,
  }),
  cell([6, 64, 0], "oak_door", { direction: 3, door_hinge_bit: true }),
  cell([3, 64, 3], "oak_slab", { "minecraft:vertical_half": "top" }),
  cell([4, 64, 3], "typed", { wood_type: 5 }),
];

const BEDS = [
  cell([0, 64, 5], "red_bed", { direction: 0, head_piece_bit: true }),
  cell([0, 64, 4], "red_bed"),
  cell([2, 64, 5], "red_bed", { direction: 2 }),
];

/** Runs for a box in which `paint` names the palette entry of each cell. */
function voxels(
  [sx, sy, sz]: Corner,
  palette: string[],
  paint: (x: number, y: number, z: number) => number,
  more: JsonObject = {}
): JsonObject {
  const runs: [number, number][] = [];
  for (let y = 0; y < sy; y++)
    for (let z = 0; z < sz; z++)
      for (let x = 0; x < sx; x++) {
        const entry = paint(x, y, z);
        const last = runs.at(-1);
        if (last?.[1] === entry) last[0]++;
        else runs.push([1, entry]);
      }
  return { palette, size: [sx, sy, sz], voxels: runs, ...more };
}
const PALETTE = ["", "stone", "minecraft:dirt", "air", "oak_log", "skip"];
const PALETTE_STATES = [{}, {}, {}, {}, { pillar_axis: "x" }, {}];
const striped = voxels([5, 3, 4], PALETTE, (x, y, z) => (x + y * z) % 6, {
  origin: at([10, 64, -20]),
});
const chunky = voxels(
  [9, 4, 7],
  PALETTE,
  (_x, y, z) => (y * 2 + (z >> 2)) % 5,
  {
    origin: at([-10, 70, 20]),
    paletteStates: PALETTE_STATES,
  }
);
const one = voxels([3, 3, 3], ["stone"], () => 0, { origin: at([0, 64, 0]) });

const stats = {
  cells: 1,
  scanCalls: 1,
  matched: 1,
  air: 0,
  filtered: 0,
  unknown: 0,
};
const captured = { regionsTruncated: false, cellsTruncated: false, stats };
/** The edge of the world. */
const EDGE = 30_000_000;

/** Names of states that the two languages could sort differently. */
const ODD_NAMES: States = {
  b_a: 1,
  ba: 2,
  "b:a": 3,
  b1: 4,
  B1: 5,
  "b-a": 6,
  "10": 7,
  "9": 8,
  "01": 9,
  "b a": 10,
  a: 'é\n"\\\u0001😀',
  aB: 11,
  Ab: 12,
  ab: 13,
  $: 14,
};

const validCases: Case[] = [
  ...both(place([cell([1, 64, 2], "stone")])),
  ...both(place([cell([1, 64, 2], "stone")], { action: "place" })).slice(1),
  ...both(place(HOUSE)),
  ...both(place(HOUSE, { origin: { x: 100, z: -7 } })),
  ...both(place(HOUSE, { origin: {} })),
  ...both(place(HOUSE, { air_mode: "place" })),
  ...both(place(HOUSE, { transform: {} })),
  ...both(place([...HOUSE].reverse())),
  ...both(place([box([5, 70, 9], [-3, 66, 2], "gold_block")])),
  // Boxes that stand alone, touch, or share a corner only.
  ...both(
    place([
      box([9, 64, 0], [11, 66, 3], "stone"),
      box([0, 64, 0], [3, 66, 3], "stone"),
      box([4, 64, 0], [5, 66, 3], "dirt"),
    ])
  ),
  ...both(
    place([
      box([0, 64, 0], [3, 66, 3], "stone"),
      box([4, 67, 4], [5, 68, 5], "stone"),
    ])
  ),
  // The last one wins, and one that vanishes leaves nothing.
  ...both(
    place([
      cell([1, 64, 1], "dirt"),
      box([0, 64, 0], [2, 64, 2], "stone"),
      box([0, 64, 0], [2, 64, 2], "glass"),
      cell([0, 64, 0], "stone"),
    ])
  ),
  // The same states in another order are the same block.
  ...both(
    place([
      cell([0, 64, 0], "oak_stairs", {
        weirdo_direction: 1,
        upside_down_bit: true,
      }),
      cell([1, 64, 0], "oak_stairs", {
        upside_down_bit: true,
        weirdo_direction: 1,
      }),
      cell([2, 64, 0], "oak_stairs"),
    ])
  ),
  ...both(place([cell([0, 64, 0], "stone", ODD_NAMES)])),
  ok(
    '{"regions":[{"x":1.0,"y":6.4e1,"z":-0,"block":"stone","states":{"n":1.50,"m":-0,"t":"\\u0041\\/","n":2e0}}],"origin":{"x":-0}}'
  ),
  ok(
    '{"regions":[{"x":1,"y":64,"z":0,"block":"stone","states":{"t":"\\ud800"}}]}',
    { known: "halfCharacter" }
  ),
  // Beds and doors go in after what they stand on, with their lower half first.
  ...both(place([...BEDS, ...FURNITURE])),
  ...both(place([...FURNITURE, box([0, 63, 0], [8, 63, 4], "stone")])),
  ...both(
    place([
      cell([0, 65, 0], "x", { upper_block_bit: "false" }),
      cell([1, 65, 0], "x", { upper_block_bit: 0 }),
      cell([2, 65, 0], "x", { upper_block_bit: "" }),
      cell([3, 65, 0], "x", { upper_block_bit: 2, head_piece_bit: false }),
      cell([4, 64, 0], "x", { head_piece_bit: true }),
      cell([5, 70, 0], "cave_air"),
      cell([6, 70, 0], "minecraft:cave_air"),
    ])
  ),
  // Runs.
  ...both(one),
  ...both({ ...one, transform: { rotation: 0 } }),
  ...both(striped),
  ...both({ ...striped, air_mode: "place" }),
  ...both({ ...striped, air_mode: "skip" }),
  ...both(chunky),
  ...both({ ...chunky, air_mode: "place" }),
  ...both({
    palette: ["dirt"],
    size: [1, 1, 1],
    voxels: [[1, 0]],
    origin: { y: 319 },
  }),
  ...both({
    palette: ["dirt", "", "dirt", "minecraft:dirt"],
    size: [7, 2, 5],
    voxels: [
      [3, 0],
      [20, 2],
      [2, 1],
      [30, 3],
      [15, 0],
    ],
  }),
  ok(
    '{"palette":["stone","dirt"], "size":[2.0,1,2e0], "voxels":[ [1.0,0] , [ 3 , 1 ]\n] ,"origin":{"y":64}}'
  ),
  // As `capture` gives them back. What it adds for people does not count.
  ...both({ ...one, ...captured, air_mode: "place" }),
  ...both({ ...one, ...captured, regionsTruncated: true, regions: [] }),
  ...both({
    ...one,
    ...captured,
    regions: [cell([0, 9000, 0], "dirt")],
    cells: [
      { block: "stone", positions: [[1, 2, 3]], states: { a: 1 } },
      { block: "a:b", positions: [] },
    ],
  }),
  ...both({ ...place(HOUSE), ...captured, size: [1, 1, 1] }),
  // The ends of the world.
  ...both(place([box([0, -64, 0], [0, 319, 0], "stone")])),
  ...both(place([cell([EDGE, 64, -EDGE], "stone")])),
  ...both(
    place([cell([EDGE, 64, 1 - EDGE], "stone")], { origin: at([0, 1, -1]) })
  ),
  ...both({ ...one, origin: at([EDGE - 2, 64, -EDGE]) }),
  // Too large for one fill, or for one task.
  ...both(place([box([0, 64, 0], [39, 103, 39], "stone")])),
  ...both(place([box([0, 0, 0], [2, 299, 200], "stone")])),
  ...both(place([box([0, 64, 0], [40_000, 64, 0], "glass")])),
  ...both(
    place(
      Array.from({ length: 70 }, (_, i) =>
        cell([i * 2, 64 + (i % 5), i % 7], i % 3 ? "stone" : "dirt")
      )
    )
  ),
  ...both(
    voxels(
      [20, 6, 20],
      ["stone", "dirt", "glass"],
      (x, y, z) => (x + y + z) % 3,
      {
        origin: at([0, 64, 0]),
      }
    )
  ),
  // More kinds than the picture has letters for, and names too long for a small task.
  ...both(
    voxels(
      [10, 1, 10],
      Array.from({ length: 100 }, (_, i) => `a:b${i}`),
      (x, _y, z) => x + z * 10,
      { origin: at([0, 64, 0]) }
    )
  ),
  ...[511, 512].flatMap((length) => [
    ok(
      voxels(
        [10, 1, 10],
        [`${"x".repeat(length - 2)}:y`, ""],
        (x, _y, z) => (x + z) % 2,
        { origin: at([0, 64, 0]) }
      )
    ),
    ok(
      voxels([12, 1, 12], ["stone", ""], (x, _y, z) => (x + z) % 2, {
        origin: at([0, 64, 0]),
        // The JSON text adds eight characters.
        paletteStates: [{ a: "s".repeat(length - 8) }, {}],
      })
    ),
  ]),
  // More than 32 blocks wide, with a higher block behind a lower one.
  ok(
    plan(
      place([
        box([0, 64, 0], [50, 64, 2], "stone"),
        cell([3, 70, 1], "dirt"),
        cell([3, 60, 2], "glass"),
        cell([40, 80, 0], "dirt"),
        box([0, 64, 40], [1, 64, 41], "glass"),
      ])
    )
  ),
];

/** Boxes far apart, so that their edges form a huge grid. */
const scattered = place(
  Array.from({ length: 300 }, (_, i) => {
    const p: Corner = [(i * 7919) % 5000, 64 + (i % 90), (i * 104_729) % 5000];
    const q: Corner = [p[0] + (i % 5), p[1] + (i % 3), p[2] + (i % 4)];
    return box(p, q, ["stone", "dirt", "glass"][i % 3]!);
  })
);
/** One long chain of boxes that overlap, which cannot be split up. */
const chain = place(
  Array.from({ length: 700 }, (_, i) =>
    box(
      [i * 2, 64 + ((i * 3) % 200), i * 2],
      [i * 2 + 2, 64 + ((i * 3) % 200) + 3, i * 2 + 2],
      ["stone", "dirt", "glass", "gold_block"][(i >> 1) % 4]!
    )
  )
);
const mergeCases: Case[] = [
  ok(plan(scattered)),
  ok(scattered),
  ok(plan(chain)),
  ok(chain),
  ok(plan({ ...scattered, transform: { rotation: 90 } })),
  ok(plan({ ...chain, transform: { rotation: 270, mirror: "x" } })),
];

const turnedCases: Case[] = [
  ...TURNS.flatMap((transform) => [
    ...both(place(HOUSE, { transform })),
    ...both(place(FURNITURE, { transform, origin: at([-5, 1, 9]) })),
    ...both({ ...striped, transform }),
    ...both({ ...chunky, transform, air_mode: "place" }),
    ok(
      plan(
        place(
          [
            box([0, 64, 0], [9, 64, 2], "stone"),
            box([20, 64, 0], [21, 65, 9], "oak_log"),
          ],
          { transform }
        )
      )
    ),
  ]),
  // Both names of a door's direction.
  ...[
    { direction: 1 },
    { "minecraft:cardinal_direction": "north" },
    { direction: 1, "minecraft:cardinal_direction": "west" },
  ].flatMap((states) =>
    both(
      place([cell([0, 64, 0], "oak_door", states)], {
        transform: { rotation: 90 },
      })
    )
  ),
  ...[
    [{ direction: 1, "minecraft:cardinal_direction": "north" }],
    [{ direction: 4 }],
    [{ direction: -1 }],
    [{ direction: 1.5 }],
    [{ "minecraft:cardinal_direction": "up" }],
    [{ direction: "1" }],
    [{ hinge: 1 }],
  ].map(([states]) =>
    fails(
      place(
        [
          cell([0, 64, 0], "stone"),
          cell([5, 64, 0], "oak_door", states as States),
        ],
        { transform: { rotation: 90 } }
      )
    )
  ),
  // What a turn cannot understand. Nothing may be written.
  ...(
    [
      ["rail"],
      ["red_bed"],
      ["odd_axis"],
      ["odd_door", undefined, "x"],
      ["custom:lamp"],
      ["no_such_block"],
      ["oak_log", { pillar_axis: "q" }],
      ["oak_log", { pillar_axis: 1 }],
      ["oak_stairs", { weirdo_direction: 4 }],
      ["oak_stairs", { weirdo_direction: 0.5 }],
      ["oak_stairs", { "minecraft:corner": "left" }],
      ["chest", { "minecraft:cardinal_direction": "North" }],
      ["barrel", { facing_direction: 6 }],
      ["barrel", { facing_direction: -1 }],
      ["iron_door", { direction: 4 }],
      ["new_chest", { "minecraft:cardinal_direction": "constructor" }],
      ["oak_stairs", { "minecraft:corner": "toString" }],
      ["stone", { constructor: "x" }],
    ] as [string, States?, string?][]
  ).map(([block, states, mirror]) =>
    fails(
      place([cell([0, 64, 0], "stone"), cell([4, 64, 0], block, states)], {
        transform: mirror ? { mirror } : { rotation: 180 },
      })
    )
  ),
  // Either name of a state, both, and both ways to be wrong.
  ...(
    [
      [
        "oak_slab",
        "minecraft:vertical_half",
        ["bottom", "top"],
        "top_slot_bit",
        [false, true],
      ],
      [
        "odd_slab",
        "minecraft:vertical_half",
        ["bottom", "top"],
        "top_slot_bit",
        [false, true],
      ],
      [
        "chest",
        "minecraft:cardinal_direction",
        ["north", "east", "south", "west", "up"],
        "facing_direction",
        [0, 1, 2, 3, 4, 5, 6],
      ],
      [
        "observer",
        "minecraft:facing_direction",
        ["down", "up", "north", "south", "west", "east", "in"],
        "facing_direction",
        [0, 1, 2, 3, 4, 5, 6],
      ],
      [
        "fence_gate",
        "minecraft:cardinal_direction",
        ["north", "east", "south", "west", "down"],
        "direction",
        [0, 1, 2, 3, 4, -1, 0.5],
      ],
      [
        "unpowered_repeater",
        "minecraft:cardinal_direction",
        ["west"],
        "direction",
        [3],
      ],
    ] as [string, string, string[], string, (number | boolean)[]][]
  ).flatMap(([block, now, names, old, values]) =>
    [
      {},
      ...names.map((name) => ({ [now]: name })),
      ...values.map((value) => ({ [old]: value })),
      ...names.flatMap((name) =>
        values.map((value) => ({ [now]: name, [old]: value }))
      ),
    ].map((states, i): Case => ({
      args: place(
        [cell([0, 64, 0], "stone"), cell([4, 64, 0], block, states as States)],
        { transform: TURNS[i % TURNS.length]! }
      ),
      expect: "same",
    }))
  ),
  // At the edge of the world, which a turn may cross.
  ...TURNS.flatMap((transform) =>
    [
      place(
        [
          box([EDGE - 4, 64, 0], [EDGE, 64, 1], "stone"),
          cell([EDGE, 65, 1], "dirt"),
        ],
        { transform }
      ),
      place(
        [
          box([-EDGE, 64, 0], [9 - EDGE, 64, 1], "stone"),
          cell([1 - EDGE, 65, 1], "dirt"),
        ],
        { transform }
      ),
      place([box([0, 64, EDGE - 9], [2, 64, EDGE], "stone")], { transform }),
      { ...one, origin: at([EDGE - 2, 64, 0]), transform },
      { ...chunky, origin: at([-EDGE, 64, EDGE - 6]), transform },
      { ...striped, origin: at([EDGE - 4, 64, -EDGE]), transform },
    ].map((args): Case => ({ args, expect: "same" }))
  ),
  // The states of the first group are wrong, or the place of the second is.
  ...["rail", "stone"].map((block) =>
    fails(
      voxels([2, 1, 40], [block, "rail"], (_x, _y, z) => Number(z > 20), {
        origin: at([EDGE - 1, 64, 0]),
        transform: { rotation: 90 },
      })
    )
  ),
  fails(
    voxels(
      [20, 1, 20],
      Array.from({ length: 257 }, (_, i) => `a:b${i}`),
      (x, _y, z) => (x + z * 20) % 257,
      {
        origin: at([0, 64, 0]),
        transform: { rotation: 90 },
      }
    )
  ),
];

const refusedCases: Case[] = [
  fails(
    plan({
      palette: ["", "skip", "air"],
      size: [3, 1, 1],
      voxels: [
        [1, 0],
        [1, 1],
        [1, 2],
      ],
    })
  ),
  fails({ palette: ["minecraft:void_air"], size: [3, 1, 1], voxels: [[3, 0]] }),
  fails({
    action: "discard_checkpoint",
    checkpoint_id: "00000000-0000-0000-0000-000000000000",
  }),
  fails({
    action: "restore",
    checkpoint_id: "ffffffff-ffff-ffff-ffff-ffffffffffff",
    conflict_policy: "abort",
  }),
  fails(
    place(HOUSE, { checkpoint_id: "12345678-1234-1234-8234-1234567890aB" })
  ),
  ...["capture", "checkpoint"].map((action) =>
    fails({ action, bounds: bounds([0, 0, 0], [32, 31, 31]) })
  ),
  fails({ op: "read", bounds: bounds([0, 0, 0], [32, 31, 31]) }),
  fails({
    op: "read",
    bounds: bounds([-30_000_000, 0, 0], [30_000_000, 319, 0]),
  }),
];

const region = cell([0, 64, 0], "stone");
const area = bounds([0, 64, 0], [2, 65, 2]);
const invalidCases: Case[] = invalid(
  {},
  { action: "place" },
  { action: "plan" },
  { action: "sequence", regions: [region] },
  { action: null, regions: [region] },
  { regions: [] },
  { regions: {} },
  { regions: null },
  { regions: [null] },
  { regions: [[]] },
  { regions: [region], extra: 1 },
  { regions: [region], bounds: area },
  { regions: [region], size: [1, 1, 1] },
  { regions: [region], palette: ["stone"] },
  { regions: [region], transform: null },
  { regions: [region], transform: { rotation: 45 } },
  { regions: [region], transform: { rotation: "90" } },
  { regions: [region], transform: { rotation: -90 } },
  { regions: [region], transform: { rotation: 360 } },
  { regions: [region], transform: { mirror: "y" } },
  { regions: [region], transform: { mirror: "x", flip: true } },
  { regions: [region], origin: { x: 0.5 } },
  { regions: [region], origin: { x: null } },
  { regions: [region], origin: { w: 1 } },
  { regions: [region], origin: [0, 0, 0] },
  { regions: [region], origin: { y: 256 } },
  { regions: [region], origin: { y: -129 } },
  { regions: [region], air_mode: "keep" },
  { regions: [region], checkpoint_id: "x" },
  { regions: [region], checkpoint_id: "12345678-1234-9234-8234-1234567890ab" },
  { regions: [region], checkpoint_id: "12345678-1234-1234-7234-1234567890ab" },
  { regions: [region], checkpoint_id: "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF" },
  { regions: [region], checkpoint_id: "1234567-81234-1234-8234-1234567890ab" },
  { regions: [{ ...region, x: 0.5 }] },
  { regions: [{ ...region, x: EDGE + 1 }] },
  { regions: [{ ...region, x: EDGE }], origin: { x: 1 } },
  { regions: [{ ...region, y: 320 }] },
  { regions: [{ ...region, y2: -65 }] },
  { regions: [{ ...region, z2: "3" }] },
  { regions: [{ ...region, z2: null }] },
  { regions: [{ ...region, w: 1 }] },
  { regions: [{ ...region, block: "" }] },
  { regions: [{ ...region, block: "Stone" }] },
  { regions: [{ ...region, block: "a:b:c" }] },
  { regions: [{ ...region, block: 'stone["a"=1]' }] },
  { regions: [{ ...region, states: { "": 1 } }] },
  { regions: [{ ...region, states: { a: null } }] },
  { regions: [{ ...region, states: { a: [1] } }] },
  { regions: [{ ...region, states: [] }] },
  { regions: [{ x: 0, y: 64, block: "stone" }] },
  { regions: [{ x: 0, y: 64, z: 0 }] },
  '{"regions":[{"x":0,"y":64,"z":0,"block":"stone","states":{"a":1e999}}]}',
  { regions: Array.from({ length: 8001 }, () => region) },
  { regions: [box([0, 0, 0], [199, 99, 100], "stone")] },
  { regions: [box([-EDGE, 0, -EDGE], [EDGE, 319, EDGE], "stone")] },
  {
    regions: [box([0, 0, 0], [199, 99, 99], "stone"), cell([0, 0, 0], "stone")],
  },
  { ...one, palette: [] },
  { ...one, palette: ["Stone"] },
  { ...one, palette: [null] },
  { ...one, palette: "stone" },
  { ...one, paletteStates: [] },
  { ...one, paletteStates: [{}, {}] },
  { ...one, paletteStates: [null] },
  { ...one, paletteStates: [{ a: {} }] },
  { ...one, size: [3, 3] },
  { ...one, size: [3, 3, 3, 1] },
  { ...one, size: [0, 3, 3] },
  { ...one, size: [3, 9, 1.5] },
  { ...one, size: [1, 385, 1], voxels: [[385, 0]] },
  { ...one, size: { x: 3, y: 3, z: 3 } },
  { ...one, voxels: [] },
  { ...one, voxels: [[26, 0]] },
  { ...one, voxels: [[28, 0]] },
  { ...one, voxels: [[27, 1]] },
  { ...one, voxels: [[27, -1]] },
  { ...one, voxels: [[27]] },
  { ...one, voxels: [[27, 0, 0]] },
  {
    ...one,
    voxels: [
      [0, 0],
      [27, 0],
    ],
  },
  {
    ...one,
    voxels: [
      [26.5, 0],
      [0.5, 0],
    ],
  },
  { ...one, voxels: [["27", 0]] },
  { ...one, voxels: [27, 0] },
  { ...one, voxels: [[2_000_001, 0]] },
  { ...one, voxels: { "0": [27, 0] } },
  {
    ...one,
    size: [2_000_000, 1, 2],
    voxels: [
      [2_000_000, 0],
      [2_000_000, 0],
    ],
  },
  { ...one, origin: at([0, 318, 0]) },
  { ...one, origin: at([EDGE, 64, 0]) },
  { ...one, origin: at([EDGE - 1, 64, 0]) },
  { ...one, origin: at([0, 64, -EDGE - 1]) },
  { ...one, origin: at([Number.MAX_SAFE_INTEGER - 1, 64, 0]) },
  { ...one, regions: [region] },
  { palette: ["stone"], size: [1, 1, 1] },
  { palette: ["stone"], voxels: [[1, 0]] },
  { size: [1, 1, 1], voxels: [[1, 0]] },
  { ...one, regionsTruncated: false },
  { ...one, ...captured, stats: undefined! },
  { ...one, ...captured, stats: { ...stats, extra: 1 } },
  { ...one, ...captured, stats: { ...stats, air: -1 } },
  { ...one, ...captured, stats: { ...stats, air: 2_000_001 } },
  { ...one, ...captured, cellsTruncated: 0 },
  { ...one, ...captured, cells: null },
  { ...one, ...captured, cells: [{ block: "stone" }] },
  { ...one, ...captured, cells: [{ block: "stone", positions: [[1, 2]] }] },
  {
    ...one,
    ...captured,
    cells: [{ block: "stone", positions: [[1, 2, 3.5]] }],
  },
  { ...one, ...captured, cells: [{ block: "stone", positions: [], more: 1 }] },
  { ...one, ...captured, regions: [{ ...region, x: 0.5 }] },
  { ...one, ...captured, extra: 1 },
  { ...place([region]), ...captured, regionsTruncated: true },
  { ...place([region]), ...captured, regions: [] },
  { ...place([region]), ...captured, size: [0, 1, 1] },
  { ...place([region]), cells: [] },
  { action: "capture" },
  { action: "capture", bounds: area, ttl_seconds: 60 },
  { action: "capture", bounds: area, palette: ["Stone"] },
  {
    action: "capture",
    bounds: area,
    palette: Array(25).fill("stone") as string[],
  },
  { action: "capture", bounds: area, palette: null },
  { action: "capture", bounds: area, format: "text" },
  { action: "capture", bounds: { min: area.min } },
  { action: "capture", bounds: { ...area, mid: area.min } },
  { action: "capture", bounds: bounds([0, 64, 0], [0, 320, 0]) },
  { action: "capture", bounds: bounds([0, 64, 0], [30_000_001, 64, 0]) },
  { action: "capture", bounds: bounds([0, 64, 0], [0.5, 64, 0]) },
  { action: "checkpoint", bounds: area, ttl_seconds: 29 },
  { action: "checkpoint", bounds: area, ttl_seconds: 901 },
  { action: "checkpoint", bounds: area, ttl_seconds: 60.5 },
  { action: "checkpoint", bounds: area, format: "rle" },
  { action: "restore", checkpoint_id: "x", conflict_policy: "abort" },
  { action: "restore", checkpoint_id: "12345678-1234-1234-8234-1234567890ab" },
  {
    action: "restore",
    checkpoint_id: "12345678-1234-1234-8234-1234567890ab",
    conflict_policy: "force",
  },
  { action: "discard_checkpoint" },
  {
    action: "discard_checkpoint",
    checkpoint_id: "12345678-1234-1234-8234-1234567890ab",
    conflict_policy: "abort",
  },
  { op: "read" },
  { op: "read", bounds: area, action: "capture" },
  { op: "read", bounds: area, x: 1 },
  { op: "read", bounds: area, format: "full ", palette: [] },
  { op: "read", bounds: area, palette: [""] },
  { op: "read", bounds: null },
  '{"op":"read","bounds":{"min":{"x":0,"y":64,"z":0},"max":{"x":0,"y":64}}}'
);

// ── Reads ──────────────────────────────────────────────────────────────────

const read = (min: Corner, max: Corner, more: JsonObject = {}): JsonObject => ({
  op: "read",
  bounds: bounds(min, max),
  ...more,
});
/** The same as `read` and as `capture`. */
const reads = (
  min: Corner,
  max: Corner,
  more: JsonObject = {},
  rest: Partial<Case> = {}
): Case[] =>
  [
    read(min, max, more),
    { action: "capture", bounds: bounds(min, max), ...more },
  ].map((args) => ({ args, expect: "success", ...rest }));

/** Fills a box of the world with blocks that depend on the place. */
const paint =
  (
    [x1, y1, z1]: Corner,
    [x2, y2, z2]: Corner,
    choose: (x: number, y: number, z: number) => [string, States?] | undefined
  ) =>
  (world: ScriptedWorld) => {
    for (let x = x1; x <= x2; x++)
      for (let y = y1; y <= y2; y++)
        for (let z = z1; z <= z2; z++) {
          const found = choose(x, y, z);
          if (found) world.setBlockDirect(x, y, z, found[0], found[1]);
        }
  };
const garden = paint([0, 64, 0], [7, 68, 7], (x, y, z) =>
  y === 64
    ? ["stone"]
    : x === z
      ? ["oak_log", { pillar_axis: y % 2 ? "x" : "y" }]
      : (x + y + z) % 5 === 0
        ? ["cave_air"]
        : x * z === 12
          ? ["stone", ODD_NAMES]
          : undefined
);
/** Too many boxes to list: every other cell. */
const checkers = paint([0, 0, 0], [19, 19, 19], (x, y, z) =>
  (x + y + z) % 2 ? ["dirt"] : undefined
);
const query =
  (reply: ReturnType<Script>, op?: string, nth = 0): Script =>
  (task, n) =>
    task.type === "blockQueryOp" && (!op || task.op === op) && n === nth
      ? reply
      : undefined;
/** Some cells of a slice cannot be read, at first or ever. */
const holes =
  (tries: number): Script =>
  (task) => {
    if (task.type !== "blockQueryOp") return undefined;
    if (task.op === "scan_region")
      return {
        data: {
          offset: task.offset,
          count: task.count,
          palette: [{ block: "minecraft:stone", states: {} }],
          indices: Array.from({ length: task.count! }, (_, i) =>
            i % 9 ? 0 : -1
          ),
        },
      };
    if (task.op === "scan" && tries-- > 0)
      return {
        data: {
          blocks: task.locations!.map((p) => ({
            ...p,
            block: null,
            loaded: false,
          })),
        },
      };
    return undefined;
  };

const readCases: Case[] = [
  ...reads([0, 64, 0], [0, 64, 0]),
  ...reads([0, 60, 0], [7, 69, 7], {}, { world: garden }),
  ...reads([7, 69, 7], [0, 60, 0], { format: "rle" }, { world: garden }),
  ...reads(
    [0, 60, 0],
    [7, 69, 7],
    { format: "full", palette: [] },
    { world: garden }
  ),
  ...reads([0, 60, 0], [7, 69, 7], { palette: ["stone"] }, { world: garden }),
  ...reads(
    [0, 60, 0],
    [7, 69, 7],
    { palette: ["minecraft:oak_log", "cave_air", "air"] },
    { world: garden }
  ),
  ...reads(
    [0, 60, 0],
    [7, 69, 7],
    { palette: ["a:b"], format: "rle" },
    { world: garden }
  ),
  ...reads([-30_000_000, -64, 29_999_999], [-29_999_998, -60, 30_000_000]),
  ...reads([0, 0, 0], [31, 31, 31]),
  ...reads([0, 0, 0], [15, 14, 15], {}, { world: checkers }),
  ...reads([0, 0, 0], [19, 19, 19], {}, { world: checkers }),
  ...reads([0, 0, 0], [31, 31, 31], { format: "rle" }, { world: garden }),
  // 4096 blocks are listed, one more are not.
  ...[15, 16].flatMap((x) =>
    reads(
      [0, 0, 0],
      [x, 15, 15],
      {},
      { world: paint([0, 0, 0], [x, 15, 15], () => ["stone"]) }
    )
  ),
  // Unread cells, which a second look finds.
  ...reads(
    [0, 64, 0],
    [5, 66, 5],
    {},
    { script: query({ statusCode: -1, statusMessage: "No" }) }
  ),
  ...reads([0, 64, 0], [5, 66, 5], {}, { script: query({ data: {} }) }),
];
const holeCases: Case[] = [0, 1, 9].flatMap((tries) =>
  ["read", "capture"].map((verb): Case => ({
    args:
      verb === "read"
        ? read([0, 64, 0], [5, 66, 5])
        : {
            action: "capture",
            bounds: bounds([0, 64, 0], [5, 66, 5]),
            palette: ["stone"],
          },
    expect: tries > 2 ? "failure" : "same",
    freshScript: () => holes(tries),
  }))
);

// ── Partial, failed and odd replies ────────────────────────────────────────

const batch =
  (reply: ReturnType<Script>, nth = 0): Script =>
  (task, n) =>
    task.type === "blockWriteBatchOp" && n === nth ? reply : undefined;
const receipts = (list: unknown): Partial<TaskResult> => ({
  data: { receipts: list },
});
/** Four fills, of 3, 1, 9 and 1 blocks. */
const four = place([
  box([0, 64, 0], [0, 64, 2], "stone"),
  cell([5, 64, 0], "stone"),
  box([0, 70, 0], [2, 70, 2], "dirt"),
  cell([5, 70, 0], "oak_log", { pillar_axis: "x" }),
]);
const sizes = [3, 1, 9, 1];
const good = sizes.map((placed) => ({ success: true, placed }));
const notLoaded = { data: { notStarted: "REGION_NOT_LOADED" } };
/** 400 fills of one block, which take tasks of 256 and 144. */
const many = voxels(
  [20, 2, 20],
  ["stone", "dirt"],
  (x, y, z) => (x + y + z) % 2,
  {
    origin: at([0, 64, 0]),
    air_mode: "place",
  }
);
const manyReceipts = (
  task: Task,
  bad: (i: number) => boolean,
  error = "No"
) => ({
  ...receipts(
    (task as { operations: unknown[] }).operations.map((_, i) =>
      bad(i) ? { success: false, error } : { success: true, placed: 1 }
    )
  ),
});

const replyCases: Case[] = [
  ok(four, { script: batch(receipts(good)) }),
  ok(four, {
    script: batch(receipts(good.map(() => ({ success: true, placed: 0 })))),
  }),
  ok(four, { script: batch(receipts(good.map(() => ({ success: true })))) }),
  // A fill that fails does not stop the others.
  ...[0, 1, 3].flatMap((n) =>
    [
      { success: false, error: "Unknown block" },
      { success: false },
      { success: false, error: null },
      { success: false, error: "" },
      { success: false, error: 7 },
      { success: false, error: { a: [1, "é"] } },
      { success: false, placed: 0, error: "with a count" },
    ].map((failure) =>
      fails(four, { script: batch(receipts(good.with(n, failure as never))) })
    )
  ),
  fails(four, {
    script: batch(receipts(good.map(() => ({ success: false })))),
  }),
  // Receipts that cannot be true, or do not say what happened to every fill.
  ...[
    [],
    null,
    {},
    good.slice(0, 3),
    [...good, good[1]],
    [{ success: false }],
    good.with(1, null as never),
    good.with(1, {} as never),
    good.with(1, { success: "true", placed: 1 } as never),
    good.with(1, { success: true, placed: 2 }),
    good.with(1, { success: true, placed: 0.5 }),
    good.with(1, { success: true, placed: -1 }),
    good.with(1, { success: true, placed: null } as never),
    good.with(1, { success: false, placed: 2 }),
  ].map((list) => fails(four, { script: batch(receipts(list)) })),
  ...[
    {},
    { data: null },
    { data: [1] },
    { data: { notStarted: "OTHER" } },
    { data: { notStarted: "REGION_NOT_LOADED", receipts: good } },
    { statusCode: -1, statusMessage: "Unknown task type" },
    { statusCode: -1, statusMessage: "Syntax error: unknown block" },
  ].map((reply) => fails(four, { script: batch(reply) })),
  // Not loaded yet: the same writes again, with a ticking area.
  ok(four, { script: batch(notLoaded) }),
  ok(place(HOUSE), { script: batch(notLoaded) }),
  fails(four, {
    script: (task) =>
      task.type === "blockWriteBatchOp" ? notLoaded : undefined,
  }),
  ...["add", "remove"].map((verb) =>
    ok(four, {
      script: (task, n) =>
        task.type === "cmd" && task.cmd.includes(verb)
          ? { statusCode: -1, statusMessage: "Too many ticking areas" }
          : batch(notLoaded)(task, n),
    })
  ),
  fails(four, {
    script: (task, n) =>
      n === 0
        ? batch(notLoaded)(task, n)
        : batch(receipts(good.with(2, { success: false } as never)), 1)(
            task,
            n
          ),
  }),
  ...[
    { statusCode: -1, statusMessage: "No" },
    { data: { loaded: "true" } },
  ].map((reply) =>
    ok(four, {
      script: (task, n) =>
        task.type === "blockQueryOp" ? reply : batch(notLoaded)(task, n),
    })
  ),
  // Several tasks. One without an answer that makes sense ends the placement.
  ok(many),
  fails(many, { script: batch({ statusCode: -1, statusMessage: "Broken" }) }),
  fails(many, {
    script: batch({ statusCode: -1, statusMessage: "Broken" }, 1),
  }),
  fails(many, { script: batch(receipts([]), 2) }),
  // At most 50 failures are listed, or 51 when the last one is a lost answer.
  ...[49, 50, 51, 300].map((count) =>
    fails(many, {
      script: (task, n) =>
        task.type === "blockWriteBatchOp"
          ? manyReceipts(task, (i) => n * 256 + i < count)
          : undefined,
    })
  ),
  fails(many, {
    script: (task, n) =>
      task.type === "blockWriteBatchOp"
        ? n === 0
          ? manyReceipts(task, (i) => i < 60)
          : { statusCode: -1, statusMessage: "Broken" }
        : undefined,
  }),
  // The usual states of the blocks do not come, or make no sense.
  ...[
    { statusCode: -1, statusMessage: "No" },
    { statusCode: 1 },
    {},
    { data: { defaults: [] } },
    { data: { defaults: {} } },
    { data: { defaults: [{ block: "minecraft:stone" }] } },
    { data: { defaults: [{ block: "stone", states: {} }] } },
    { data: { defaults: [{ block: "minecraft:stone", states: { a: null } }] } },
    { data: { defaults: [{ block: "minecraft:stone", states: [] }] } },
    { data: { defaults: [null] } },
  ].flatMap((reply) => [
    fails(
      place([cell([0, 64, 0], "gold_block")], { transform: { mirror: "x" } }),
      {
        script: query(reply, "defaults"),
      }
    ),
  ]),
];

/** What a pack without `defaults` says about one block at a time. */
const describeCases: Case[] = [
  ...both(place(FURNITURE, { transform: { rotation: 90 } })),
  // They are known by now.
  ok(place(FURNITURE, { transform: { rotation: 180 } })),
  ...[
    { statusCode: -1, statusMessage: "No" },
    {},
    { data: { block: "minecraft:gold_block" } },
    { data: { block: "gold_block", example: { states: {} } } },
    { data: { block: null, example: { states: {} } } },
    { data: { example: { states: 5 } } },
    { data: { example: { states: { a: 1 } } } },
  ].map((reply): Case => ({
    args: place([cell([0, 64, 0], "gold_block")], {
      transform: { mirror: "x" },
    }),
    expect: "same",
    script: query(reply, "describe"),
  })),
];

// ── Checkpoints ────────────────────────────────────────────────────────────

const HANDLE = { checkpoint_id: "$CHECKPOINT" };
const keep = { keep: true };
const take = (min: Corner, max: Corner, more: JsonObject = {}): JsonObject => ({
  action: "checkpoint",
  bounds: bounds(min, max),
  ...more,
});
const restore = (conflict_policy: "abort" | "overwrite"): JsonObject => ({
  action: "restore",
  ...HANDLE,
  conflict_policy,
});
const discard = ok({ action: "discard_checkpoint", ...HANDLE }, keep);
const change = (p: Corner, block: string, states?: States) => ({
  keep: true,
  world: (world: ScriptedWorld) => world.setBlockDirect(...p, block, states),
});
/** Doors on stone, a bed, and lamps to change. */
const room = (world: ScriptedWorld) => {
  paint([0, 63, 0], [7, 63, 7], () => ["stone"])(world);
  for (const upper_block_bit of [false, true]) {
    const y = upper_block_bit ? 65 : 64;
    world.setBlockDirect(1, y, 1, "oak_door", {
      ...REGISTRY["minecraft:oak_door"],
      upper_block_bit,
    });
    world.setBlockDirect(2, y, 1, "iron_door", {
      ...REGISTRY["minecraft:iron_door"],
      upper_block_bit,
    });
  }
  for (const [direction, [dx, dz]] of [
    [0, 1],
    [-1, 0],
    [0, -1],
    [1, 0],
  ].entries()) {
    const [x, z] = [2 + (direction % 2) * 3, 3 + (direction >> 1) * 3];
    world.setBlockDirect(x, 64, z, "red_bed", {
      direction,
      head_piece_bit: false,
    });
    world.setBlockDirect(x + dx!, 64, z + dz!, "red_bed", {
      direction,
      head_piece_bit: true,
    });
  }
};
const inRoom = (steps: Case[]): Case[] => [
  ok(take([0, 63, 0], [7, 66, 7]), { world: room }),
  ...steps.map((step) => ({ keep: true, ...step })),
  discard,
];

const checkpointCases: Case[] = [
  ok(take([0, 64, 0], [3, 66, 3])),
  fails(place(HOUSE, HANDLE), keep),
  ok(plan(place([cell([1, 64, 1], "oak_log")], HANDLE)), keep),
  ok(
    place(
      [box([0, 64, 0], [2, 65, 2], "stone"), cell([1, 65, 1], "oak_stairs")],
      HANDLE
    ),
    keep
  ),
  ok(place([cell([1, 65, 1], "air")], HANDLE), keep),
  ok(
    place([cell([2, 65, 1], "counted", { b1: 2, "2": 3, B1: 4 })], HANDLE),
    keep
  ),
  ok({ ...one, ...HANDLE, transform: { rotation: 90 } }, keep),
  ok(restore("abort"), keep),
  ok(restore("abort"), keep),
  discard,
  fails({ action: "discard_checkpoint", ...HANDLE }, keep),
  fails(restore("overwrite"), keep),
  // Edits by others.
  ...inRoom([
    fails(restore("abort"), change([3, 64, 0], "gold_block")),
    ok(restore("overwrite"), {}),
    ok(restore("abort"), {}),
    ok(place([cell([3, 64, 0], "stone")], HANDLE), {}),
    fails(restore("abort"), change([4, 64, 0], "dirt")),
    // The placement is checked against what it should have changed, and nothing else.
    fails(place([cell([3, 64, 0], "glass")], HANDLE), {}),
    fails(restore("abort"), {}),
    fails(place([cell([3, 64, 0], "glass")], HANDLE), {}),
    ok(restore("overwrite"), {}),
  ]),
  // One half of a door or bed, or what it stands on.
  ...(
    [
      [1, 64, 1],
      [1, 65, 1],
      [2, 65, 1],
      [1, 63, 1],
      [2, 64, 3],
      [2, 64, 4],
      [5, 64, 3],
      [4, 64, 3],
      [2, 64, 6],
      [2, 64, 5],
      [5, 64, 6],
      [6, 64, 6],
      [5, 63, 6],
    ] as Corner[]
  ).flatMap((p) => inRoom([ok(restore("overwrite"), change(p, "air"))])),
  // Halves that turned around.
  ...inRoom([
    ok(
      restore("overwrite"),
      change([1, 65, 1], "oak_door", { upper_block_bit: false, direction: 2 })
    ),
    ok(
      restore("overwrite"),
      change([2, 64, 4], "red_bed", { head_piece_bit: false, direction: 1 })
    ),
    ok(
      restore("overwrite"),
      change([3, 66, 3], "red_bed", { head_piece_bit: 1, direction: 9 })
    ),
    ok(
      restore("overwrite"),
      change([0, 66, 0], "oak_door", { upper_block_bit: 1 })
    ),
  ]),
  // Many changes: only 64 are listed.
  ok(take([0, 0, 0], [15, 15, 15], { ttl_seconds: 30 }), { world: checkers }),
  ok(place([box([0, 0, 0], [15, 7, 15], "glass")], HANDLE), keep),
  fails(restore("abort"), {
    keep: true,
    world: paint([3, 0, 3], [9, 3, 9], () => ["gold_block"]),
  }),
  ok(restore("overwrite"), keep),
  discard,
  // Not everything can be read, or a write fails halfway.
  ...inRoom([
    fails(place([cell([3, 64, 0], "stone")], HANDLE), {
      script: batch(receipts([{ success: false, error: "No" }])),
    }),
    fails(restore("abort"), {}),
    fails(restore("overwrite"), {
      script: (task) =>
        task.type === "blockQueryOp" && task.op !== "loaded"
          ? { statusCode: -1, statusMessage: "No" }
          : undefined,
    }),
    ok(restore("overwrite"), {}),
    // The pack says that it placed a block, but the world does not have it.
    fails(place([cell([3, 64, 0], "stone")], HANDLE), {
      script: batch(receipts([{ success: true, placed: 1 }])),
    }),
    ok(restore("overwrite"), {}),
    fails(restore("overwrite"), {
      ...change([4, 64, 0], "dirt"),
      script: batch(receipts([{ success: true, placed: 1 }])),
    }),
    fails(restore("overwrite"), {
      ...change([4, 64, 0], "dirt"),
      script: batch(receipts([{ success: false }])),
    }),
    ok(restore("overwrite"), {}),
  ]),
  fails(take([0, 64, 0], [3, 66, 3]), {
    script: (task) =>
      task.type === "blockQueryOp" && task.op !== "loaded"
        ? { statusCode: -1, statusMessage: "No" }
        : undefined,
  }),
  // Wrong states, found before anything is written.
  ...inRoom([
    fails(place([cell([3, 64, 0], "stone", { a: 1 })], HANDLE), {}),
    fails(place([cell([3, 64, 0], "no_such_block")], HANDLE), {}),
    ok(place([cell([3, 64, 0], "rail")], HANDLE), {}),
    fails(
      place([cell([3, 64, 0], "rail")], {
        ...HANDLE,
        transform: { rotation: 90 },
      }),
      {}
    ),
  ]),
  // Four of the largest fill the store.
  ...Array.from({ length: 4 }, () => ok(take([0, 0, 0], [31, 31, 31]))),
  fails(take([0, 0, 0], [0, 0, 0])),
];
/** Eight small ones are the most, too. In a pair of its own, because they stay. */
const fullStoreCases: Case[] = [
  ...Array.from({ length: 8 }, () => ok(take([0, 0, 0], [1, 1, 1]))),
  fails(take([0, 0, 0], [1, 1, 1])),
  discard,
  ok(take([0, 0, 0], [1, 1, 1])),
];

// ── Lost answers and connections ───────────────────────────────────────────

const lost = { known: "noReceipt" } as const;
const onAdd =
  (reply: ReturnType<Script>): Script =>
  (task, n) =>
    task.type === "cmd" && task.cmd.includes(" add ")
      ? reply
      : batch(notLoaded)(task, n);
/** Each of these takes several seconds. */
const slowCases: Case[][] = [
  ...(["silence", "restart"] as const).flatMap((what) => [
    [fails(four, { script: batch(what), ...lost })],
    [fails(many, { script: batch(what), ...lost })],
    [fails(many, { script: batch(what, 1), ...lost })],
    [
      fails(four, {
        script: (task, n) =>
          n === 0 ? batch(notLoaded)(task, n) : batch(what, 1)(task, n),
        ...lost,
      }),
    ],
    // With a checkpoint.
    [
      ok(take([0, 64, 0], [5, 70, 5])),
      fails(place([cell([1, 64, 1], "stone")], HANDLE), {
        script: batch(what),
        keep: true,
        ...lost,
      }),
      { args: restore("abort"), expect: "failure", keep: true },
      { args: restore("overwrite"), expect: "same", keep: true },
    ],
  ]),
  // The usual states never come.
  [
    fails(place(FURNITURE, { transform: { rotation: 90 } }), {
      script: query("silence", "defaults"),
      ...lost,
    }),
  ],
  [
    fails(place(FURNITURE, { transform: { rotation: 90 } }), {
      script: query("restart", "defaults"),
    }),
  ],
  // Without an answer the ticking area may exist, so it is removed.
  [ok(four, { script: onAdd("silence") })],
  // The connection goes before anything is written.
  [fails(four, { script: onAdd("restart") })],
  [
    fails(four, {
      script: (task, n) =>
        task.type === "blockQueryOp" ? "restart" : batch(notLoaded)(task, n),
    }),
  ],
  [fails(read([0, 64, 0], [5, 66, 5]), { script: query("restart") })],
  [fails({ action: "capture", bounds: area }, { script: query("restart") })],
  [fails(take([0, 64, 0], [3, 66, 3]), { script: query("restart") })],
  [ok(read([0, 64, 0], [5, 66, 5]), { script: query("silence") })],
  // While the placement or the restoring is checked.
  [
    ok(take([0, 64, 0], [5, 70, 5])),
    fails(place([cell([1, 64, 1], "stone")], HANDLE), {
      script: (task) =>
        task.type === "blockQueryOp" && task.op === "scan_region"
          ? "restart"
          : undefined,
      keep: true,
    }),
    fails(restore("overwrite"), keep),
  ],
  [
    ok(take([0, 64, 0], [5, 70, 5])),
    fails(restore("overwrite"), {
      ...change([1, 64, 1], "stone"),
      script: query("restart", "scan_region", 1),
    }),
  ],
];

const write =
  (reply: ReturnType<Script>, nth = 0): Script =>
  (task, n) =>
    task.type === "blockWriteOp" && n === nth ? reply : undefined;
/** For a pack that takes one fill per task. */
const singleCases: Case[] = [
  ok(four),
  ok(place(HOUSE)),
  ok(place(FURNITURE, { transform: { rotation: 270 } })),
  ok(many),
  ...[0, 1, 3].map((n) =>
    fails(four, {
      script: write({ statusCode: -1, statusMessage: "Unknown block" }, n),
    })
  ),
  ok(four, {
    script: write({ statusCode: -1, statusMessage: "0 blocks filled" }),
  }),
  fails(four, {
    script: write({ statusCode: -1, statusMessage: "10 blocks filled" }),
  }),
  ok(four, { script: write({ data: {} }) }),
  fails(four, { script: write({ data: { placed: "2" } }) }),
  fails(four, { script: write({ data: { placed: 4 } }) }),
];
const singleSlowCases: Case[][] = [
  [fails(four, { script: write("silence", 2), ...lost })],
  [fails(four, { script: write("restart", 1), ...lost })],
  [fails(many, { script: write("silence", 70), ...lost })],
];

const offlineCases: Case[] = [
  fails(four),
  fails(plan(four)),
  fails({ action: "capture", bounds: area }),
  fails(take([0, 64, 0], [3, 66, 3])),
  fails({
    action: "discard_checkpoint",
    checkpoint_id: "00000000-0000-0000-0000-000000000000",
  }),
  fails(read([0, 64, 0], [3, 66, 3])),
  fails(read([0, 0, 0], [99, 99, 99])),
  ...invalid({ regions: [] }, { op: "read" }),
];

// ── Random cases ───────────────────────────────────────────────────────────

const KINDS: [string, States[]][] = [
  ["stone", [{}]],
  ["minecraft:dirt", [{}]],
  ["glass", [{}]],
  ["air", [{}]],
  [
    "oak_log",
    [{}, { pillar_axis: "x" }, { pillar_axis: "z" }, { pillar_axis: "y" }],
  ],
  [
    "oak_stairs",
    [
      {},
      { weirdo_direction: 2 },
      { upside_down_bit: true, weirdo_direction: 1 },
      { "minecraft:corner": "outer_right" },
    ],
  ],
  [
    "chest",
    [{}, { "minecraft:cardinal_direction": "east" }, { facing_direction: 5 }],
  ],
  [
    "oak_slab",
    [{}, { "minecraft:vertical_half": "top" }, { top_slot_bit: true }],
  ],
  [
    "fence_gate",
    [
      {},
      { direction: 2, open_bit: true },
      { "minecraft:cardinal_direction": "north" },
    ],
  ],
  ["oak_door", [{}, { direction: 2 }, { upper_block_bit: true }]],
  ["red_bed", [{}, { head_piece_bit: true, direction: 3 }]],
];
const RARE: [string, States[]][] = [
  ["rail", [{}]],
  ["custom:lamp", [{}, { lit: false }]],
  ["nothing", [{}]],
  ["stone", [{ a: 1 }]],
];

function randomCases(count: number, seed: number): Case[] {
  const random = randomFrom(seed);
  const whole = (lo: number, hi: number) =>
    Math.floor(lo + random() * (hi - lo + 1));
  const chance = (p: number) => random() < p;
  const pick = <T>(list: readonly T[]): T => list[whole(0, list.length - 1)]!;
  const kind = (): { block: string; states?: States } => {
    const [block, states] = pick(chance(0.01) ? RARE : KINDS);
    return chance(0.6) ? { block, states: pick(states) } : { block };
  };
  const options = (): JsonObject => ({
    ...(chance(0.6) ? { action: chance(0.5) ? "plan" : "place" } : {}),
    ...(chance(0.4) ? { transform: pick([...TURNS, {}]) } : {}),
    ...(chance(0.4) ? { air_mode: pick(["skip", "place"]) } : {}),
  });
  const corner = (): JsonObject =>
    at([whole(-60, 60), whole(0, 90), whole(-60, 60)]);
  const byRegions = (): JsonObject => {
    const reach = pick([3, 6, 12, 40]);
    const most = pick([1, 3, 8]);
    const regions = Array.from({ length: whole(1, pick([4, 12, 60])) }, () => {
      const p: Corner = [whole(0, reach), whole(0, reach), whole(0, reach)];
      return {
        ...at(p),
        ...(chance(0.8) ? { x2: p[0] + whole(-most, most) } : {}),
        ...(chance(0.8) ? { y2: p[1] + whole(-most, most) } : {}),
        ...(chance(0.8) ? { z2: p[2] + whole(-most, most) } : {}),
        ...kind(),
      };
    });
    return { ...options(), regions, origin: { ...corner(), y: whole(10, 90) } };
  };
  const byRuns = (): JsonObject => {
    const size: Corner = [whole(1, 14), whole(1, 9), whole(1, 14)];
    const kinds = Array.from({ length: whole(1, 7) }, kind);
    const longest = pick([1, 2, 5, 30, 400]);
    const voxels: [number, number][] = [];
    for (let left = size[0] * size[1] * size[2]; left > 0;) {
      const run = Math.min(left, whole(1, longest));
      voxels.push([run, whole(0, kinds.length)]);
      left -= run;
    }
    return {
      ...options(),
      size,
      voxels,
      palette: ["", ...kinds.map((k) => k.block)],
      ...(chance(0.7)
        ? { paletteStates: [{}, ...kinds.map((k) => k.states ?? {})] }
        : {}),
      ...(chance(0.8) ? { origin: corner() } : {}),
    };
  };
  /** Changes a member somewhere in the arguments. */
  const mutate = (node: Json): void => {
    if (!node || typeof node !== "object") return;
    const holder = node as JsonObject;
    const name = pick(Object.keys(holder));
    if (name === undefined) return;
    if (typeof holder[name] === "object" && chance(0.75))
      return mutate(holder[name]!);
    if (chance(0.2) && !Array.isArray(node)) delete holder[name];
    else
      holder[name] = pick<Json>([
        null,
        true,
        "x",
        "",
        0,
        -1,
        1.5,
        3,
        1e9,
        [],
        {},
        "stone",
        [1, 1],
      ]);
  };
  const scatter = (world: ScriptedWorld, seedOf: number) => {
    const next = randomFrom(seedOf);
    for (let i = 0; i < 300; i++) {
      const [block, states] = KINDS[Math.floor(next() * KINDS.length)]!;
      world.setBlockDirect(
        Math.floor(next() * 12),
        64 + Math.floor(next() * 8),
        Math.floor(next() * 12),
        normalizeBlockId(block),
        states[Math.floor(next() * states.length)]
      );
    }
  };
  return Array.from({ length: count }, (_, i): Case => {
    if (i % 6 === 5) {
      const low: Corner = [whole(-2, 11), whole(62, 71), whole(-2, 11)];
      const high: Corner = [whole(0, 13), whole(62, 73), whole(0, 13)];
      const world = whole(1, 1e9);
      return {
        args: {
          ...(chance(0.5) ? { op: "read" } : { action: "capture" }),
          bounds: bounds(low, high),
          ...(chance(0.4) ? { format: pick(["full", "rle"]) } : {}),
          ...(chance(0.4)
            ? {
                palette: Array.from(
                  { length: whole(0, 3) },
                  () => kind().block
                ),
              }
            : {}),
        },
        expect: "same",
        world: (w) => scatter(w, world),
      };
    }
    // A copy, because some members are shared between cases.
    const args = structuredClone(i % 2 ? byRuns() : byRegions());
    if (chance(0.15)) mutate(args);
    if (chance(0.12)) {
      // Some fills fail, some place less than they should.
      const failing = whole(1, 1e9);
      return {
        args,
        expect: "same",
        script: (task, n) => {
          if (task.type !== "blockWriteBatchOp") return undefined;
          const next = randomFrom(failing + n);
          return receipts(
            task.operations.map(() =>
              next() < 0.2
                ? { success: false, error: `E${n}` }
                : { success: true, placed: Math.floor(next() * 2) }
            )
          );
        },
      };
    }
    return { args, expect: "same" };
  });
}

/** Random edits of a region that a checkpoint covers, by the tool and by others. */
function randomCheckpoints(count: number, seed: number): Case[] {
  const random = randomFrom(seed);
  const whole = (lo: number, hi: number) =>
    Math.floor(lo + random() * (hi - lo + 1));
  const pick = <T>(list: readonly T[]): T => list[whole(0, list.length - 1)]!;
  const spot = (): Corner => [whole(0, 7), whole(63, 66), whole(0, 7)];
  const full = (block: string, states: States): States => ({
    ...REGISTRY[normalizeBlockId(block)],
    ...states,
  });
  return Array.from({ length: count }, () =>
    inRoom(
      Array.from({ length: whole(1, 4) }, (): Case => {
        const [block, states] = pick(KINDS);
        const edits = Array.from({ length: whole(0, 2) }, () => {
          const [other, choices] = pick(KINDS);
          return [spot(), other, full(other, pick(choices))] as const;
        });
        const world = (w: ScriptedWorld) => {
          for (const [p, other, more] of edits)
            w.setBlockDirect(...p, other, more);
        };
        const args =
          random() < 0.5
            ? restore(pick(["abort", "overwrite"]))
            : place([box(spot(), spot(), block, pick(states))], HANDLE);
        return { args, expect: "same", world };
      })
    )
  ).flat();
}

// ── Running ────────────────────────────────────────────────────────────────

const failures: string[] = [];
const kinds = { success: 0, failure: 0, invalid: 0 };
const seenKnown = new Map<string, number>();
let blocksCompared = 0;
let tasksCompared = 0;

async function settle(
  name: keyof typeof KNOWN,
  a: Result,
  b: Result,
  ts: Side
): Promise<void> {
  await (KNOWN[name].settle as Settle)(a, b, ts);
  seenKnown.set(name, (seenKnown.get(name) ?? 0) + 1);
}

async function compare(
  { ts, blood }: Pair,
  group: string,
  cases: Case[]
): Promise<void> {
  let matched = 0;
  for (const c of cases) {
    const args = typeof c.args === "string" ? c.args : JSON.stringify(c.args);
    try {
      const started = Date.now();
      const [a, b] = await Promise.all([run(ts, c), run(blood, c)]);
      if (a.envelope?.["delivery"]) {
        await settle("largeResultInline", a, b, ts);
        settleTimes(ts, a, started);
      }
      const kind = a.invalid
        ? "invalid"
        : a.envelope!["success"] === true
          ? "success"
          : "failure";
      if (c.expect !== "same")
        assert.equal(
          kind,
          c.expect,
          `TypeScript: ${JSON.stringify(a.envelope)}`
        );
      kinds[kind]++;
      if (c.known) await settle(c.known, a, b, ts);
      if (a.invalid) assert.deepEqual(a.tasks, [], "a task was sent");
      assert.deepEqual(b.envelope, a.envelope);
      assert.equal(b.invalid, a.invalid);
      // Text compares fast and shows the order of members too.
      if (JSON.stringify(b.tasks) !== JSON.stringify(a.tasks))
        assert.deepEqual(b.tasks, a.tasks, "tasks");
      if (JSON.stringify(b.tasks) !== JSON.stringify(a.tasks))
        assert.fail(
          `order of members: ${JSON.stringify(b.tasks)} instead of ${JSON.stringify(a.tasks)}`
        );
      if (b.world.join("\n") !== a.world.join("\n"))
        assert.deepEqual(b.world, a.world, "world");
      tasksCompared += a.tasks.length;
      blocksCompared += a.world.length;
      matched++;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      failures.push(`${group}: ${args.slice(0, 600)}\n${why.slice(0, 3000)}`);
    }
  }
  console.log(`${group}: ${matched}/${cases.length} match`);
}

/** What calls get while another one, which waits for an answer that never comes, uses the same
 * checkpoint. */
async function compareBusy({ ts, blood }: Pair): Promise<void> {
  const ask = async (side: Side) => {
    const taken = await run(side, ok(take([0, 64, 0], [3, 66, 3])));
    assert.equal(taken.envelope!["success"], true);
    const first = run(
      side,
      fails(place([cell([1, 64, 1], "stone")], HANDLE), {
        script: batch("silence"),
        keep: true,
      })
    );
    await Bun.sleep(1000);
    const others: Json[] = [];
    for (const args of [
      place([cell([2, 64, 1], "dirt")], HANDLE),
      restore("overwrite"),
      { action: "discard_checkpoint", ...HANDLE },
    ]) {
      const text = JSON.stringify(args).replaceAll(
        "$CHECKPOINT",
        handles.get(side)!.at(-1)!
      );
      const reply = (await rpc(
        side,
        "tools/call",
        `"name":"schematic","arguments":${text},`
      )) as JsonObject;
      others.push(reply["structuredContent"]!);
    }
    return { others, first: await first };
  };
  const [a, b] = await Promise.all([ask(ts), ask(blood)]);
  try {
    assert(
      JSON.stringify(a.others).match(/Checkpoint is in use/g)?.length === 3
    );
    assert.deepEqual(b.others, a.others);
    await settle("noReceipt", a.first, b.first, ts);
    assert.deepEqual(b.first, a.first);
    console.log("checkpoint in use: 4/4 match");
  } catch (error) {
    failures.push(`checkpoint in use: ${(error as Error).message}`);
  }
}

async function compareListing({ ts, blood }: Pair): Promise<void> {
  const [theirs, ours] = await Promise.all(
    [ts, blood].map(async (side) => {
      const { tools } = (await rpc(side, "tools/list", "")) as {
        tools: JsonObject[];
      };
      return ["schematic", "block_query"].map((name) => {
        const { outputSchema: _result, ...tool } = tools.find(
          (t) => t["name"] === name
        )!;
        const schema = tool["inputSchema"] as JsonObject;
        const plain = plainSchema(
          schema,
          (schema["$defs"] ?? {}) as JsonObject
        );
        return { ...tool, inputSchema: plain };
      });
    })
  );
  assert.deepEqual(ours, theirs);
  console.log("tools/list: 2/2 match");
}

interface Lane {
  pack?: Capabilities;
  groups: Array<[string, Case[]]>;
  offline?: boolean;
  busy?: boolean;
}

async function runLane(pair: Pair, lane: Lane): Promise<void> {
  try {
    if (lane.offline) await compareListing(pair);
    if (lane.busy) await compareBusy(pair);
    for (const [group, cases] of lane.groups)
      if (cases.length) await compare(pair, group, cases);
    if (lane.offline) {
      await pair.disconnect();
      await compare(pair, "no pack", offlineCases);
    }
  } finally {
    await pair.stop();
  }
}

const cases = option("cases", 1200);
const seed = option("seed", 1);
const older = { bulkBlockWrites: false };
const mixed = [ok(four), ok(many), ok(place(HOUSE)), ok(striped), ok(chunky)];
const PARTS: Record<string, () => Lane[]> = {
  written: () => [
    { groups: [["valid calls", validCases]], offline: true },
    { groups: [["overlaps far apart", mergeCases]] },
    { groups: [["turned", turnedCases]] },
    {
      groups: [
        ["invalid arguments", invalidCases],
        ["refused", refusedCases],
        ["checkpoint store", fullStoreCases],
      ],
    },
    { groups: [["reads", readCases]] },
    { groups: [["reads with holes", holeCases]] },
    { groups: [["odd replies", replyCases]] },
    { groups: [["checkpoints", checkpointCases]] },
    { pack: older, groups: [["no bulk writes", singleCases]] },
    { pack: { guardedWrites: false }, groups: [["no guarded writes", mixed]] },
    {
      pack: { smallWriteBatches: false },
      groups: [["no small batches", mixed]],
    },
    {
      pack: { materialDefaults: false },
      groups: [["one block described at a time", describeCases]],
    },
    {
      pack: { regionReads: false },
      groups: [["no region reads", [...readCases.slice(0, 8), ...inRoom([])]]],
    },
    {
      pack: { ...older, regionReadiness: false, blockWriteModes: false },
      groups: [["the oldest pack", mixed]],
    },
  ],
  random: () => [
    ...Array.from({ length: 6 }, (_, i): Lane => ({
      groups: [
        [
          `random calls ${i + 1}`,
          randomCases(Math.ceil(cases / 6), seed * 100 + i),
        ],
      ],
    })),
    ...Array.from({ length: 2 }, (_, i): Lane => ({
      groups: [
        [
          `random checkpoints ${i + 1}`,
          randomCheckpoints(Math.ceil(cases / 40), seed * 100 + 50 + i),
        ],
      ],
    })),
    {
      pack: older,
      groups: [
        [
          "random calls, no bulk writes",
          randomCases(Math.ceil(cases / 12), seed * 100 + 90),
        ],
      ],
    },
  ],
  slow: () => [
    { groups: [["checkpoint in use", []]], busy: true },
    ...slowCases.map((steps, i): Lane => ({
      groups: [[`lost answers ${i + 1}`, steps]],
    })),
    ...singleSlowCases.map((steps, i): Lane => ({
      pack: older,
      groups: [[`no bulk writes, lost answers ${i + 1}`, steps]],
    })),
  ],
};

const wanted = process.argv.find((a) => a.startsWith("--part="))?.slice(7);
assert(!wanted || PARTS[wanted], `no part ${wanted}`);
const executable = resolve(
  process.argv.slice(2).find((a) => !a.startsWith("--")) ??
    resolve(import.meta.dir, "../bridge")
);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7) ?? "";
const parts = wanted ? [wanted] : Object.keys(PARTS);
const { error: log } = console;
// The TypeScript bridge logs what it does.
console.error = () => {};
for (const part of parts) {
  const lanes = PARTS[part]!().filter(({ groups }) =>
    groups.some(([group]) => group.includes(only))
  );
  // One at a time and before any call, because a free port that a bridge is about to use could go
  // to another bridge or to a call.
  const pairs: Pair[] = [];
  for (const lane of lanes)
    pairs.push(
      await startPair(
        executable,
        { materialDefaults: true, ...lane.pack },
        BlockWorld
      )
    );
  await Promise.all(lanes.map((lane, i) => runLane(pairs[i]!, lane)));
}
console.error = log;
console.log("\nKnown differences:");
for (const [name, { part, reason }] of Object.entries(KNOWN)) {
  const count = seenKnown.get(name) ?? 0;
  console.log(`- ${name} (${count} cases): ${reason}`);
  if (!count && !only && parts.includes(part))
    failures.push(`Known difference ${name} no longer occurs`);
}
for (const reason of OTHER_DIFFERENCES) console.log(`- ${reason}`);
for (const failure of failures) console.error(`\nMISMATCH ${failure}`);
const total = kinds.success + kinds.failure + kinds.invalid;
console.log(
  `\n${total} calls (${kinds.success} succeed, ${kinds.failure} fail, ${kinds.invalid} invalid on TypeScript), ${tasksCompared} tasks, ${blocksCompared} blocks, ${failures.length} mismatches`
);
process.exit(failures.length === 0 ? 0 : 1);
