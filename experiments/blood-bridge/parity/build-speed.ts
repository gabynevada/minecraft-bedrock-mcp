/**
 * Times computing large shapes and merging them into fills, in Blood and in
 * TypeScript under Bun, and checks that both find the same fills.
 *
 *     bun parity/build-speed.ts [--rounds=15] [--warmup=8]
 *
 * "shape" lists the positions, "fills" merges them, and "both" is timed on its
 * own. Everything runs on one thread. Times are medians after warming up.
 */
import {
  calculateVolume,
  optimizeBlocks,
} from "../../../src/utils/block-optimizer.js";
import { positionsOf, sendShape, type Shape } from "./build-geometry.js";
import { option, Output, Script, withDriver } from "./harness.js";

const ROUNDS = option("rounds", 15);
const WARMUP = option("warmup", 8);
/** Blood needs few milliseconds, so it can afford more rounds. */
const BLOOD_ROUNDS = 10;

const a = { x: 100, y: 100, z: -100 };
const curve = Array.from({ length: 10 }, (_, i) => ({
  x: 100 + i * 60,
  y: 100 + (i % 3) * 60,
  z: -100 + i * i * 9,
}));
/** Shapes close to what the tool accepts. */
const SHAPES: [string, Shape][] = [
  ["cube 32x32x32", { name: "cube", a, b: { x: 131, y: 131, z: -69 } }],
  ["line of 100", { name: "line", a, b: { x: 157, y: 157, z: -43 } }],
  ["sphere, radius 20", { name: "sphere", a, sizes: [20] }],
  [
    "sphere, radius 20, hollow",
    { name: "sphere", a, sizes: [20], hollow: true },
  ],
  ["ellipsoid 50x10x27", { name: "ellipsoid", a, sizes: [50, 10, 27] }],
  ["ellipsoid 24x24x24", { name: "ellipsoid", a, sizes: [24, 24, 24] }],
  ["cylinder 30x28", { name: "cylinder", a, sizes: [30, 28] }],
  [
    "cylinder 30x50, hollow",
    { name: "cylinder", a, sizes: [30, 50], hollow: true },
  ],
  ["torus 50, 16", { name: "torus", a, sizes: [50, 16] }],
  ["helix 50x100, 20 turns", { name: "helix", a, sizes: [100, 50, 20] }],
  [
    "bezier, 1000 segments",
    {
      name: "bezier",
      a,
      b: { x: 800, y: 100, z: 900 },
      controls: curve,
      sizes: [1000],
    },
  ],
  ["paraboloid 20x45", { name: "paraboloid", a, sizes: [20, 45] }],
  [
    "hyperboloid 16, 6 x 60",
    { name: "hyperboloid", a, sizes: [16, 60, 0.375] },
  ],
];

const median = (values: number[]) =>
  values.toSorted((x, y) => x - y)[Math.floor(values.length / 2)]!;

function time(work: () => unknown): number {
  const times: number[] = [];
  for (let i = 0; i < WARMUP + ROUNDS; i++) {
    const start = performance.now();
    work();
    if (i >= WARMUP) times.push(performance.now() - start);
  }
  return median(times);
}

const typescript = SHAPES.map(([, shape]) => {
  const positions = positionsOf(shape);
  return [
    time(() => positionsOf(shape)),
    time(() => optimizeBlocks(positions)),
    time(() => optimizeBlocks(positionsOf(shape))),
  ];
});

const script = new Script();
for (const [, shape] of SHAPES) {
  script.count(WARMUP * BLOOD_ROUNDS).count(ROUNDS * BLOOD_ROUNDS);
  sendShape(script, shape);
}
// `--dump=FILE` keeps the input for profiling the driver by hand.
const dump = process.argv.find((x) => x.startsWith("--dump="))?.slice(7);
if (dump) await Bun.write(dump, script.bytes());

await withDriver(
  "bridge.parity.build_speed.main",
  ["foundation", "build", "build-speed"],
  async (run) => {
    const out = new Output(await run(script.bytes()));
    const show = (ms: number) => ms.toFixed(ms < 10 ? 3 : 1).padStart(7);
    console.log("milliseconds, TypeScript -> Blood");
    for (const [i, [name, shape]] of SHAPES.entries()) {
      const want = optimizeBlocks(positionsOf(shape));
      const count = out.count();
      const fills = out.count();
      let covered = 0;
      const same = want.rectangles.every((r) => {
        covered += calculateVolume(r);
        return [r.from, r.to].every(
          (p) => p.x === out.num() && p.y === out.num() && p.z === out.num()
        );
      });
      if (
        !same ||
        fills !== want.fillOperationCount ||
        out.num() !== covered ||
        out.num() !== want.compressionRatio
      )
        throw new Error(`${name}: the fills differ`);
      const columns = ["shape", "fills", "both"].map((column, k) => {
        const blood = median(
          Array.from({ length: out.count() }, () => out.count() / 1e6)
        );
        const ts = typescript[i]![k]!;
        return `${column} ${show(ts)} -> ${show(blood)} (${(ts / blood).toFixed(0)}x)`;
      });
      console.log(
        `${name.padEnd(26)} ${String(count).padStart(6)} blocks ${String(fills).padStart(5)} fills  ${columns.join("  ")}`
      );
    }
    out.finish();
  }
);
