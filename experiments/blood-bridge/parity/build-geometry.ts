/**
 * Compares the shapes, rotations and fills of `geometry.blood` and
 * `optimizer.blood` with the TypeScript originals: every position and every
 * fill, in order, bit for bit. `build.ts` runs this.
 *
 * Bun takes sines from the system, which rounds a few of them wrongly; Blood
 * rounds them all correctly. A result that differs is computed again in
 * TypeScript with exact sines. If Blood matches that one, it is listed apart as
 * "last bit of a sine"; any other difference is a mismatch.
 */
import {
  calculateAdaptiveSegments,
  calculateBezierPositions,
  calculateCubePositions,
  calculateCylinderPositions,
  calculateEllipsoidPositions,
  calculateHelixPositions,
  calculateHyperboloidPositions,
  calculateLinePositions,
  calculateParaboloidPositions,
  calculateSpherePositions,
  calculateTorusPositions,
  planCube,
} from "../../../src/utils/geometry/index.js";
import {
  optimizeBlocks,
  type OptimizationResult,
  type Position,
} from "../../../src/utils/block-optimizer.js";
import {
  applyDirectionalTransform,
  type DirectionalParams,
  type RotationParams,
} from "../../../src/utils/integration/rotation-transformer.js";
import { withExactTrig } from "./exact-trig.js";
import { Output, Report, Script, withDriver } from "./harness.js";

export type Axis = "x" | "y" | "z";

/** One call of a calculator, as both sides need it. */
export interface Shape {
  name: string;
  a: Position;
  b?: Position;
  sizes?: number[];
  controls?: Position[];
  axis?: Axis;
  hollow?: boolean;
  /** Grows or opens to the negative side of its axis. */
  negative?: boolean;
  /** A left-handed screw. */
  left?: boolean;
}

const CODES: Record<string, string> = {
  cube: "c",
  line: "l",
  sphere: "s",
  ellipsoid: "e",
  cylinder: "y",
  torus: "t",
  helix: "h",
  bezier: "b",
  paraboloid: "p",
  hyperboloid: "o",
};
export const SHAPES = Object.keys(CODES);

export function positionsOf(s: Shape): Position[] {
  const { a, b = a, controls = [], axis = "y", hollow = false } = s;
  const [n = 0, m = 0, k = 0] = s.sizes ?? [];
  const side = s.negative ? "negative" : "positive";
  switch (s.name) {
    case "cube":
      return calculateCubePositions(a, b, hollow);
    case "line":
      return calculateLinePositions(a, b);
    case "sphere":
      return calculateSpherePositions(a, n, hollow);
    case "ellipsoid":
      return calculateEllipsoidPositions(a, n, m, k, hollow);
    case "cylinder":
      return calculateCylinderPositions(a, n, m, axis, hollow);
    case "torus":
      return calculateTorusPositions(a, n, m, hollow, axis);
    case "helix":
      return calculateHelixPositions(
        a,
        n,
        m,
        k,
        axis,
        side,
        s.left ? "left" : "right"
      );
    case "bezier":
      return calculateBezierPositions(a, b, controls, n);
    case "paraboloid":
      return calculateParaboloidPositions(a, n, m, side, hollow, axis);
    default:
      return calculateHyperboloidPositions(a, n, m, k, hollow, axis);
  }
}

const point = (script: Script, p: Position) => script.num(p.x, p.y, p.z);

export function sendShape(script: Script, s: Shape): void {
  script.op(CODES[s.name]!);
  point(script, s.a);
  point(script, s.b ?? s.a);
  script.list(s.sizes ?? [], (n) => script.num(n));
  script.list(s.controls ?? [], (p) => point(script, p));
  script
    .op(s.axis ?? "y")
    .flag(s.hollow ?? false)
    .flag(s.negative ?? false)
    .flag(s.left ?? false);
}

/** Position lists as the raw numbers that travel. */
function flat(points: readonly Position[]): Float64Array {
  const out = new Float64Array(points.length * 3);
  points.forEach((p, i) => out.set([p.x, p.y, p.z], i * 3));
  return out;
}

function takeNumbers(out: Output, count: number): Float64Array {
  return new Float64Array(out.take(count * 8).slice().buffer);
}

/** The first difference, or null. `Object.is` tells -0 from 0. */
function difference(
  what: string,
  want: Float64Array,
  got: Float64Array
): string | null {
  const same =
    want.length === got.length &&
    Buffer.compare(
      new Uint8Array(want.buffer, want.byteOffset, want.byteLength),
      new Uint8Array(got.buffer, got.byteOffset, got.byteLength)
    ) === 0;
  if (same) return null;
  const at = want.findIndex((v, i) => !Object.is(v, got[i]));
  // Two NaNs may have different bits and still be the same to JavaScript.
  if (at < 0 && want.length === got.length) return null;
  return `${what}: ${want.length} numbers wanted, ${got.length} given; at ${at} ${want[at]} became ${got[at]}`;
}

function planNumbers(plan: OptimizationResult): [Float64Array, Float64Array] {
  return [
    flat(plan.rectangles.flatMap((r) => [r.from, r.to])),
    new Float64Array([plan.originalBlockCount, plan.compressionRatio]),
  ];
}

function takePlan(out: Output): [Float64Array, Float64Array] {
  return [takeNumbers(out, out.count() * 6), takeNumbers(out, 2)];
}

function planDifference(
  want: [Float64Array, Float64Array],
  got: [Float64Array, Float64Array]
): string | null {
  return (
    difference("fills", want[0], got[0]) ??
    difference("block count and ratio", want[1], got[1])
  );
}

/** mulberry32: the same cases on every run with the same seed. */
export function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- Written cases ---------------------------------------------------------

const AXES: Axis[] = ["x", "y", "z"];
const BOTH = [false, true];
const origin = { x: 0, y: 64, z: 0 };
const CENTERS: Position[] = [
  origin,
  { x: -0, y: -0, z: -0 },
  { x: -37, y: -60, z: 1201 },
  { x: 29_999_950, y: 100, z: -29_999_950 },
];

function writtenShapes(name: string): Shape[] {
  const at = (make: (a: Position, hollow: boolean) => Shape[]) =>
    CENTERS.flatMap((a) => BOTH.flatMap((hollow) => make(a, hollow)));
  switch (name) {
    case "cube":
      return at((a, hollow) =>
        [
          [0, 0, 0],
          [1, 1, 1],
          [2, 2, 2],
          [-3, 2, -4],
          [0, 9, 9],
          [31, -31, 31],
          [15, 1, 100],
          [2.5, 1.25, -3.75],
        ].map(([x, y, z]) => ({
          name,
          a,
          b: { x: a.x + x!, y: a.y + y!, z: a.z + z! },
          hollow,
        }))
      );
    case "line":
      return CENTERS.flatMap((a) =>
        [
          [0, 0, 0],
          [100, 0, 0],
          [0, -100, 0],
          [0, 0, 100],
          [57, 57, 57],
          [-57, 57, -57],
          [3, 2, 1],
          [-1, -2, -3],
          [99, 1, 0],
          [1, 99, 1],
          [50, 50, 1],
          [2, 2, 99],
          [70, -70, 10],
        ].map(([x, y, z]) => ({
          name,
          a,
          b: { x: a.x + x!, y: a.y + y!, z: a.z + z! },
        }))
      );
    case "sphere":
      return at((a, hollow) =>
        [1, 1.2, 1.5, 2, 2.3, 2.5, 3, 7.999, 10, 19.9, 20].map((n) => ({
          name,
          a,
          sizes: [n],
          hollow,
        }))
      );
    case "ellipsoid":
      return [
        ...at((a, hollow) =>
          [
            [1, 1, 1],
            [1, 2, 3],
            [5, 1, 5],
            [12, 3, 7],
            [1, 25, 1],
            [50, 1, 1],
          ].map((sizes) => ({ name, a, sizes, hollow }))
        ),
        // The largest that the tool computes, although it then refuses to build it.
        { name, a: origin, sizes: [50, 50, 50], hollow: false },
        { name, a: origin, sizes: [50, 50, 50], hollow: true },
        { name, a: origin, sizes: [24, 24, 24], hollow: false },
      ];
    case "cylinder":
      return at((a, hollow) =>
        AXES.flatMap((axis) =>
          [
            [1, 1],
            [2, 3],
            [2.5, 2],
            [7, 12],
            [30, 5],
          ].map((sizes) => ({ name, a, sizes, axis, hollow }))
        )
      ).concat([
        { name, a: origin, sizes: [30, 28], hollow: false },
        { name, a: origin, sizes: [30, 50], hollow: true },
        { name, a: origin, sizes: [30, 50], hollow: false },
      ]);
    case "torus":
      return at((a, hollow) =>
        [
          [3, 1],
          [3, 2],
          [8, 3],
          [15.5, 4.5],
          [50, 1],
          [30, 20],
        ].flatMap((sizes) =>
          AXES.map((axis) => ({ name, a, sizes, axis, hollow }))
        )
      ).concat([
        { name, a: origin, sizes: [50, 16], hollow: false },
        { name, a: origin, sizes: [50, 20], hollow: false },
      ]);
    case "helix":
      return CENTERS.flatMap((a) =>
        AXES.flatMap((axis) =>
          [
            [2, 1, 0.5],
            [2, 1, 20],
            [100, 1, 0.5],
            [5, 2, 2],
            [25, 8, 1.5],
            [33, 7, 3.3],
            [100, 50, 20],
          ].flatMap((sizes) =>
            BOTH.flatMap((negative) =>
              BOTH.map((left) => ({ name, a, sizes, axis, negative, left }))
            )
          )
        )
      );
    case "bezier":
      return CENTERS.flatMap((a) => {
        const by = (x: number, y: number, z: number) => ({
          x: a.x + x,
          y: a.y + y,
          z: a.z + z,
        });
        const many = Array.from({ length: 10 }, (_, i) =>
          by(i * 9 - 20, (i % 3) * 12, i * -7)
        );
        return [
          { controls: [] as Position[], n: 50 },
          { controls: [a], n: 50 },
          { controls: [by(15, 20, 15)], n: 50 },
          { controls: [by(15, 20, 15)], n: 10.5 },
          { controls: [by(20, 15, 10), by(40, -4, 20)], n: 100 },
          { controls: many, n: 1000 },
          { controls: many, n: 999.75 },
          { controls: [by(4000, 0, -9000)], n: 1000 },
        ].flatMap(({ controls, n }) => [
          { name, a, b: by(30, 0, 30), controls, sizes: [n] },
          { name, a, b: a, controls, sizes: [n] },
        ]);
      });
    case "paraboloid":
      return at((a, hollow) =>
        BOTH.flatMap((negative) =>
          [
            [2, 1],
            [2, 2],
            [3, 4],
            [9, 12],
            [50, 7],
          ].flatMap((sizes) =>
            AXES.map((axis) => ({ name, a, sizes, axis, hollow, negative }))
          )
        )
      ).concat([{ name, a: origin, sizes: [50, 50], hollow: true }]);
    default:
      return at((a, hollow) =>
        [
          [3, 4, 1 / 3],
          [3, 5, 2 / 3],
          [10, 20, 0.5],
          [10, 21, 0.1],
          [50, 6, 0.6],
        ].flatMap((sizes) =>
          AXES.map((axis) => ({ name, a, sizes, axis, hollow }))
        )
      ).concat([{ name, a: origin, sizes: [50, 100, 0.6], hollow: true }]);
  }
}

// --- Random cases ----------------------------------------------------------

function randomShape(name: string, random: () => number): Shape {
  const between = (lo: number, hi: number) => lo + random() * (hi - lo);
  const whole = (lo: number, hi: number) => Math.floor(between(lo, hi + 1));
  const chance = (p: number) => random() < p;
  /** Mostly small, sometimes up to the limit, and now and then a fraction. */
  const size = (lo: number, usual: number, most: number) => {
    const hi = chance(0.06) ? most : usual;
    return chance(0.2) ? between(lo, hi) : whole(lo, hi);
  };
  const reach = chance(0.1) ? 29_000_000 : 300;
  const a = {
    x: whole(-reach, reach),
    y: whole(-64, 319),
    z: whole(-reach, reach),
  };
  const near = (d: number) => ({
    x: a.x + whole(-d, d),
    y: a.y + whole(-d, d),
    z: a.z + whole(-d, d),
  });
  const hollow = chance(0.5);
  const axis = AXES[whole(0, 2)]!;
  switch (name) {
    case "cube":
      return { name, a, b: near(chance(0.1) ? 18 : 6), hollow };
    case "line":
      return { name, a, b: near(chance(0.5) ? 57 : 12) };
    case "sphere":
      return { name, a, sizes: [size(1, 9, 20)], hollow };
    case "ellipsoid": {
      const most = chance(0.05) ? 28 : 12;
      const sizes = [0, 0, 0].map(() => size(1, most, most));
      return { name, a, sizes, hollow };
    }
    case "cylinder":
      return {
        name,
        a,
        sizes: [size(1, 9, 30), size(1, 12, 25)],
        axis,
        hollow,
      };
    case "torus": {
      const major = size(3, 16, 50);
      return {
        name,
        a,
        sizes: [major, between(1, Math.min(20, major - 1))].map((n, i) =>
          i && chance(0.8) ? Math.round(n) : n
        ),
        axis,
        hollow,
      };
    }
    case "helix":
      return {
        name,
        a,
        sizes: [size(2, 30, 100), size(1, 10, 50), between(0.5, 20)],
        axis,
        negative: chance(0.5),
        left: chance(0.5),
      };
    case "bezier":
      return {
        name,
        a,
        b: near(60),
        controls: Array.from({ length: whole(1, 10) }, () => near(80)),
        sizes: [size(10, 200, 1000)],
      };
    case "paraboloid":
      return {
        name,
        a,
        sizes: [size(2, 12, 50), whole(1, chance(0.1) ? 50 : 15)],
        axis,
        hollow,
        negative: chance(0.5),
      };
    default: {
      const base = whole(3, chance(0.06) ? 50 : 12);
      return {
        name,
        a,
        sizes: [base, whole(4, 25), whole(1, base - 1) / base],
        axis,
        hollow,
      };
    }
  }
}

// --- Rotations -------------------------------------------------------------

const ANGLES = [
  0, 30, 45, 60, 90, 120, 135, 180, 225, 270, 315, 360, -90, -45, 450, 1, 17.3,
  89.999, 1e-9, 1234.5, -0,
];
const DIRECTIONS = ["+x", "-x", "+y", "-y", "+z", "-z", "custom"] as const;

interface Rotation {
  points: Position[];
  params: DirectionalParams;
}

function rotations(random: () => number): Rotation[] {
  const spots = [
    calculateLinePositions(origin, { x: 9, y: 70, z: -4 }),
    calculateSpherePositions(origin, 2.5, true),
    calculateCylinderPositions(CENTERS[2]!, 3, 5, "y", false),
    [CENTERS[3]!, { x: 29_999_960, y: 104, z: -29_999_940 }],
    [CENTERS[1]!],
    [],
  ];
  const out: Rotation[] = [];
  for (const points of spots) {
    for (const direction of DIRECTIONS)
      out.push({ points, params: { direction } });
    for (const axis of AXES)
      for (const angle of ANGLES)
        for (const center of [points[0] ?? origin, { x: 0.5, y: 60, z: -3 }])
          out.push({
            points,
            params: { rotations: [{ axis, angle, origin: center }] },
          });
  }
  const turn = (): RotationParams => ({
    axis: AXES[Math.floor(random() * 3)]!,
    angle: random() < 0.3 ? 90 * Math.floor(random() * 9 - 4) : random() * 720,
    origin: {
      x: Math.round(random() * 40 - 20),
      y: Math.round(random() * 40 + 40),
      z: Math.round(random() * 40 - 20),
    },
  });
  for (let i = 0; i < 500; i++) {
    const made = randomShape(SHAPES[i % SHAPES.length]!, random);
    const points = positionsOf(made).slice(0, 4000);
    const direction = DIRECTIONS[Math.floor(random() * 7)]!;
    const turns = Array.from({ length: Math.floor(random() * 4) }, turn);
    out.push({
      points,
      params: {
        ...(random() < 0.6 ? { direction } : {}),
        ...(random() < 0.6 ? { rotations: turns } : {}),
      },
    });
  }
  return out;
}

/** Loose points, some of them twice, far apart, or between two blocks. */
function clouds(random: () => number): Position[][] {
  const out: Position[][] = [
    [],
    [origin],
    [origin, origin],
    [
      { x: 0, y: 0, z: 0 },
      { x: -0, y: -0, z: -0 },
    ],
    [
      { x: 1e15, y: 0, z: 0 },
      { x: -1e15, y: 0, z: 1 },
      { x: 1e15 + 1, y: 0, z: 0 },
    ],
    [
      { x: 0.1 + 0.2, y: 0, z: 0 },
      { x: 0.3, y: 0, z: 0 },
      { x: 1.3, y: 0, z: 0 },
    ],
    Array.from({ length: 200 }, (_, z) => ({ x: 0, y: 0, z })),
    Array.from({ length: 3000 }, (_, i) => ({ x: i, y: -i, z: i * 3 })),
  ];
  for (let i = 0; i < 600; i++) {
    const spread = [3, 6, 12, 70, 200][i % 5]!;
    const count = Math.floor(random() * [30, 200, 1500][i % 3]!);
    const step = i % 7 === 0 ? 0.5 : 1;
    const coordinate = () => Math.floor(random() * spread - spread / 2) * step;
    out.push(
      Array.from({ length: count }, () => ({
        x: coordinate(),
        y: i % 11 === 0 ? 64 : coordinate(),
        z: coordinate(),
      }))
    );
  }
  return out;
}

// --- Comparison ------------------------------------------------------------

/** Exact sines take long, so each angle is only worked out once. */
function exactly<T>(use: () => T): T {
  return withExactTrig(() => {
    for (const name of ["sin", "cos"] as const) {
      const exact = Math[name];
      const known = new Map<number, number>();
      Math[name] = (x) => {
        let y = known.get(x);
        if (y === undefined) known.set(x, (y = exact(x)));
        return y;
      };
    }
    return use();
  });
}

/** Compares one part and says whether everything matched. */
export async function compareGeometry(
  part: string,
  count: number,
  seed: number
): Promise<boolean> {
  const script = new Script();
  const report = new Report();
  const sineOnly: string[] = [];
  const checks: ((out: Output) => void)[] = [];
  const random = randomFrom(seed * 100 + SHAPES.indexOf(part) + 2);

  /** Holds `judge` against TypeScript, and if it differs against exact sines. */
  function settle(
    group: string,
    what: string,
    judge: () => string | null
  ): void {
    const wrong = judge();
    if (wrong !== null && exactly(judge) === null) {
      sineOnly.push(`${group}: ${what}: ${wrong}`);
      report.add(group, null);
    } else report.add(group, wrong === null ? null : `${what}: ${wrong}`);
  }

  const addShape = (group: string, s: Shape) => {
    script.op("S");
    sendShape(script, s);
    checks.push((out) => {
      const points = takeNumbers(out, out.count() * 3);
      const plan = takePlan(out);
      const what = JSON.stringify(s);
      settle(`${group}, positions`, what, () =>
        difference("positions", flat(positionsOf(s)), points)
      );
      settle(`${group}, fills`, what, () =>
        planDifference(planNumbers(optimizeBlocks(positionsOf(s))), plan)
      );
    });
    if (s.name === "cube") {
      point(point(script.op("C"), s.a), s.b!).flag(s.hollow!);
      checks.push((out) => {
        const plan = takePlan(out);
        settle(`${group}, direct plan`, JSON.stringify(s), () =>
          planDifference(planNumbers(planCube(s.a, s.b!, s.hollow!)), plan)
        );
      });
    }
    if (s.name === "bezier") {
      point(point(script.op("N"), s.a), s.b!);
      script.list(s.controls!, (p) => point(script, p));
      checks.push((out) => {
        const got = takeNumbers(out, 1);
        settle(`${group}, segment count`, JSON.stringify(s), () =>
          difference(
            "segments",
            new Float64Array([
              calculateAdaptiveSegments(s.a, s.b!, s.controls!),
            ]),
            got
          )
        );
      });
    }
  };

  if (part === "rotations") {
    for (const { points, params } of rotations(random)) {
      script.op("R").list(points, (p) => point(script, p));
      script.text(params.direction ?? "").flag(!!params.rotations);
      script.list(params.rotations ?? [], (r) =>
        point(script.op(r.axis).num(r.angle), r.origin)
      );
      checks.push((out) => {
        const said = out.text();
        const got = takeNumbers(out, out.count() * 3);
        settle(
          "rotations",
          `${points.length} points, ${JSON.stringify(params)}`,
          () => {
            const want = applyDirectionalTransform(points, params);
            return want.transformInfo === said
              ? difference("positions", flat(want.positions), got)
              : `text "${want.transformInfo}" became "${said}"`;
          }
        );
      });
    }
  } else if (part === "points") {
    for (const points of clouds(random)) {
      script.op("O").list(points, (p) => point(script, p));
      checks.push((out) => {
        const plan = takePlan(out);
        settle("loose points, fills", `${points.length} points`, () =>
          planDifference(planNumbers(optimizeBlocks(points)), plan)
        );
      });
    }
  } else {
    for (const s of writtenShapes(part)) addShape(`${part}, written`, s);
    for (let i = 0; i < count; i++)
      addShape(`${part}, random`, randomShape(part, random));
  }

  await withDriver(
    "bridge.parity.build.main",
    ["foundation", "build"],
    async (run) => {
      const out = new Output(await run(script.bytes()));
      for (const check of checks) check(out);
      out.finish();
    }
  );
  const clean = report.print();
  if (sineOnly.length) {
    console.log(
      `last bit of a sine: ${sineOnly.length} differ from TypeScript, and match it with exact sines`
    );
    for (const line of sineOnly) console.log(`  ${line.slice(0, 400)}`);
  }
  return clean;
}

export const GEOMETRY_PARTS = [...SHAPES, "rotations", "points"];
