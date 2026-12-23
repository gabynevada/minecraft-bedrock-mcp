/**
 * Compares the Blood entity models and picture renderers with the TypeScript
 * originals.
 *
 *     bun experiments/blood-bridge/parity/views.ts [--seed=1] [--scenes=400]
 *
 * Both sides get the same scenes. Pictures are compared by decoded pixels, and
 * titles, captions and legends as text. Exits 1 when anything differs.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  entityIsoBoxes,
  entityModel,
  hitPart,
} from "../../../src/utils/render/entity-model.js";
import type { ModelPart } from "../../../src/utils/render/entity-model.js";
import type { MarkerKind } from "../../../src/utils/render/grid-image.js";
import {
  entityKind,
  facingName,
  markerLegend,
} from "../../../src/utils/render/views.js";
import type {
  EntityVisual,
  SceneEntity,
} from "../../../src/utils/render/views.js";
import { exactSinCos, withExactTrig } from "./exact-trig.js";
import { option, Output, Report, Script, withDriver } from "./harness.js";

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

// --- Run -------------------------------------------------------------------

trigCases();
entityCases();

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
  `Math.sin and Math.cos on this system: ${system.different} of ${system.compared} values not correctly rounded, by at most ${system.most.toExponential(1)} of the value`
);
if (!clean) process.exit(1);
