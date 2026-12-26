/**
 * Compares the Blood renderer foundation with the TypeScript original.
 *
 *     bun blood/parity/foundation.ts [--seed=1] [--scenes=600]
 *
 * It builds `foundation.blood` as a throwaway package outside the checkout,
 * sends both sides the same commands and compares every result. Exits 1 when
 * anything differs.
 */

import { hasNewerCase } from "./steady.js";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, inflateSync } from "node:zlib";
import {
  blockColor,
  blockShape,
  blockSideColor,
  isTranslucent,
  isWater,
  terrainSideColor,
} from "../../src/utils/render/block-style.js";
import { buildCommand } from "./harness.js";
import type { BlockShape } from "../../src/utils/render/block-style.js";
import { Canvas, mix, shade } from "../../src/utils/render/canvas.js";
import type { RGB } from "../../src/utils/render/canvas.js";

const PROJECT = join(import.meta.dir, "..");
const REPO = join(PROJECT, "..");

function option(name: string, fallback: number): number {
  const found = process.argv.find((a) => a.startsWith(`--${name}=`));
  return found ? Number(found.slice(name.length + 3)) : fallback;
}

// --- Commands for the Blood side -------------------------------------------

class Script {
  private readonly parts: Uint8Array[] = [];

  op(code: string): this {
    this.parts.push(new TextEncoder().encode(code));
    return this;
  }
  num(...values: number[]): this {
    // Copy: the parts are joined only at the end.
    this.parts.push(new Uint8Array(new Float64Array(values).buffer));
    return this;
  }
  color(c: RGB): this {
    this.parts.push(new Uint8Array(c));
    return this;
  }
  count(n: number): this {
    this.parts.push(new Uint8Array(new BigUint64Array([BigInt(n)]).buffer));
    return this;
  }
  text(s: string): this {
    const bytes = new TextEncoder().encode(s);
    this.count(bytes.length).parts.push(bytes);
    return this;
  }
  bytes(): Uint8Array {
    return Buffer.concat(this.parts);
  }
}

class Output {
  private at = 0;
  constructor(private readonly data: Uint8Array) {}

  take(n: number): Uint8Array {
    if (this.at + n > this.data.length) throw new Error("Blood output ended");
    this.at += n;
    return this.data.subarray(this.at - n, this.at);
  }
  num(): number {
    return new Float64Array(this.take(8).slice().buffer)[0]!;
  }
  blob(): Uint8Array {
    return this.take(
      Number(new BigUint64Array(this.take(8).slice().buffer)[0]!)
    );
  }
  finish(): void {
    if (this.at !== this.data.length)
      throw new Error("Blood output has extra bytes");
  }
}

/** Results that both sides owe, checked in the order they were asked for. */
interface Check {
  group: string;
  run(out: Output): string | null;
}

const script = new Script();
const checks: Check[] = [];

function same(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.compare(a, b) === 0;
}

function expectBytes(group: string, what: string, want: Uint8Array): void {
  checks.push({
    group,
    run(out) {
      const got = out.take(want.length);
      return same(got, want)
        ? null
        : `${what}: want ${want.join()}, got ${got.join()}`;
    },
  });
}

function expectNumber(group: string, what: string, want: number): void {
  checks.push({
    group,
    run(out) {
      const got = out.num();
      // Object.is tells -0 from 0.
      return Object.is(got, want) ? null : `${what}: want ${want}, got ${got}`;
    },
  });
}

// --- PNG -------------------------------------------------------------------

interface Png {
  layout: string;
  header: Uint8Array;
  filtered: Uint8Array;
  pixels: Uint8Array;
}

function decodePng(file: Uint8Array): Png {
  const view = new DataView(file.buffer, file.byteOffset, file.length);
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!same(file.subarray(0, 8), new Uint8Array(signature)))
    throw new Error("bad PNG signature");
  const layout: string[] = [];
  const idat: Uint8Array[] = [];
  let header = new Uint8Array();
  let at = 8;
  while (at < file.length) {
    const length = view.getUint32(at);
    const type = new TextDecoder().decode(file.subarray(at + 4, at + 8));
    const body = file.subarray(at + 8, at + 8 + length);
    const crc = view.getUint32(at + 8 + length);
    if (crc32(file.subarray(at + 4, at + 8 + length)) !== crc)
      throw new Error(`bad CRC in ${type}`);
    layout.push(type);
    if (type === "IHDR") header = body.slice();
    if (type === "IDAT") idat.push(body);
    at += 12 + length;
  }
  const hv = new DataView(header.buffer);
  const width = hv.getUint32(0);
  const height = hv.getUint32(4);
  const stride = width * 3;
  // inflateSync also checks the zlib header and the Adler-32 checksum.
  const filtered = inflateSync(Buffer.concat(idat));
  if (filtered.length !== (stride + 1) * height)
    throw new Error("wrong amount of image data");
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    if (filtered[y * (stride + 1)] !== 2) throw new Error("not an Up filter");
    for (let i = 0; i < stride; i++) {
      const above = y ? pixels[(y - 1) * stride + i]! : 0;
      pixels[y * stride + i] = filtered[y * (stride + 1) + 1 + i]! + above;
    }
  }
  return { layout: layout.join(), header, filtered, pixels };
}

const totals = { pixels: 0, bloodPng: 0, nodePng: 0 };

/** Compares the framebuffer, then the PNG that each side makes from it. */
function expectCanvas(group: string, what: string, cv: Canvas): void {
  script.op("E");
  totals.pixels += cv.width * cv.height;
  checks.push({
    group: `${group}: framebuffer`,
    run(out) {
      const got = out.blob();
      if (same(got, cv.data)) return null;
      if (got.length !== cv.data.length) return `${what}: wrong size`;
      const at = cv.data.findIndex((v, i) => v !== got[i]);
      const p = Math.floor(at / 3);
      return `${what}: first difference at ${p % cv.width},${Math.floor(p / cv.width)} channel ${at % 3}: want ${cv.data[at]}, got ${got[at]}`;
    },
  });
  checks.push({
    group: `${group}: PNG`,
    run(out) {
      const file = out.blob();
      const original = cv.toPng();
      totals.bloodPng += file.length;
      totals.nodePng += original.length;
      const got = decodePng(file);
      const want = decodePng(original);
      if (got.layout !== want.layout) return `${what}: chunks ${got.layout}`;
      if (!same(got.header, want.header)) return `${what}: IHDR differs`;
      if (!same(got.filtered, want.filtered)) return `${what}: rows differ`;
      return same(got.pixels, cv.data) ? null : `${what}: pixels differ`;
    },
  });
}

/** Draws on both sides. */
class Scene {
  private readonly cv: Canvas;

  constructor(
    readonly width: number,
    readonly height: number,
    background: RGB
  ) {
    this.cv = new Canvas(width, height, background);
    script.op("N").num(width, height).color(background);
  }
  pixel(x: number, y: number, c: RGB, alpha: number): void {
    this.cv.pixel(x, y, c, alpha);
    script.op("P").num(x, y).color(c).num(alpha);
  }
  rect(box: [number, number, number, number], c: RGB, alpha: number): void {
    this.cv.fillRect(...box, c, alpha);
    script
      .op("R")
      .num(...box)
      .color(c)
      .num(alpha);
  }
  polygon(pts: [number, number][], c: RGB, alpha: number): void {
    this.cv.fillPolygon(pts, c, alpha);
    script
      .op("G")
      .count(pts.length)
      .num(...pts.flat())
      .color(c)
      .num(alpha);
  }
  circle(x: number, y: number, r: number, c: RGB, alpha: number): void {
    this.cv.fillCircle(x, y, r, c, alpha);
    script.op("C").num(x, y, r).color(c).num(alpha);
  }
  line(ends: [number, number, number, number], c: RGB, alpha: number): void {
    this.cv.line(...ends, c, alpha);
    script
      .op("L")
      .num(...ends)
      .color(c)
      .num(alpha);
  }
  text(x: number, y: number, text: string, c: RGB, scale: number): void {
    this.cv.text(x, y, text, c, scale);
    script.op("T").num(x, y).text(text).color(c).num(scale);
  }
  label(
    x: number,
    y: number,
    text: string,
    c: RGB,
    scale: number,
    plate: RGB,
    alpha: number
  ): void {
    this.cv.label(x, y, text, c, scale, plate, alpha);
    script
      .op("B")
      .num(x, y)
      .text(text)
      .color(c)
      .num(scale)
      .color(plate)
      .num(alpha);
  }
  get(x: number, y: number): void {
    script.op("g").num(x, y);
    const want = new Uint8Array(this.cv.get(x, y));
    expectBytes("get", `get ${x},${y}`, want);
  }
  done(group: string, what: string): void {
    expectCanvas(group, what, this.cv);
  }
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
const color = (): RGB => [whole(0, 255), whole(0, 255), whole(0, 255)];

/** A coordinate on or around `size`: fractional, whole, on a half, or far out. */
function coordinate(size: number): number {
  const x = between(-0.4 * size, 1.4 * size);
  return pick([x, x, x, Math.round(x), Math.floor(x) + 0.5, x * 20]);
}

const alpha = () =>
  pick([1, 1, random(), random(), 0.5, 0.28, 0.45, 0.12, 0, 1.5]);
const scale = () => pick([1, 2, 3, 1.5, 0.5, 0.75, between(0.2, 4)]);

const ALPHABET = Array.from(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-+.,:=/()<>^? _!#\u00e9\u00df\ufb03\u0149\u{1f600}"
);
const words = () =>
  Array.from({ length: whole(0, 14) }, () => pick(ALPHABET)).join("");

function drawSomething(s: Scene): void {
  const { width: w, height: h } = s;
  const x = coordinate(w);
  const y = coordinate(h);
  switch (whole(0, 6)) {
    case 0:
      return s.pixel(Math.round(x), Math.round(y), color(), alpha());
    case 1:
      return s.rect([x, y, between(-5, w), between(-5, h)], color(), alpha());
    case 2: {
      const near = random() < 0.5;
      const pts = Array.from({ length: whole(2, 7) }, (): [number, number] =>
        near
          ? [x + between(-20, 20), y + between(-20, 20)]
          : [coordinate(w), coordinate(h)]
      );
      return s.polygon(pts, color(), alpha());
    }
    case 3:
      return s.circle(x, y, between(-1, w / 2), color(), alpha());
    case 4:
      return s.line([x, y, coordinate(w), coordinate(h)], color(), alpha());
    case 5:
      return s.text(x, y, words(), color(), scale());
    default:
      return s.label(x, y, words(), color(), scale(), color(), alpha());
  }
}

// --- Canvas cases ----------------------------------------------------------

const BELOW_HALF = 0.49999999999999994;
const ODD_NUMBERS = [NaN, Infinity, -Infinity, 1e300, -1e300, 2 ** 53, -0];

function canvasCases(): void {
  // Every pair of old and new channel values, for alphas that hit exact halves
  // and the largest number below one half.
  const alphas = [0, -0, 5e-324, 0.12, 0.25, 0.28, 0.35, 0.45, BELOW_HALF, 0.5];
  alphas.push(0.55, 0.6, 0.65, 0.75, 1 - 2 ** -53, 1, 2, -0.5, -3.7, NaN);
  alphas.push(-1e30, -Infinity, Infinity);
  for (let i = 0; i < 12; i++) alphas.push(random());
  for (const a of alphas) {
    const s = new Scene(256, 256, [0, 0, 0]);
    for (let d = 0; d < 256; d++)
      s.rect([d, 0, 1, 256], [d, 255 - d, d ^ 85], 1);
    for (let c = 0; c < 256; c++) s.rect([0, c, 256, 1], [c, c, 255 - c], a);
    s.done("blend, all value pairs", `alpha ${a}`);
  }

  // Isometric tiles share edges: each pixel must be painted exactly once.
  const tiles = new Scene(200, 160, [9, 9, 9]);
  for (let r = 0; r < 12; r++)
    for (let c = 0; c < 12; c++) {
      const x = 100 + (c - r) * 7.3;
      const y = 10 + (c + r) * 4.15;
      const pts: [number, number][] = [
        [x, y],
        [x + 7.3, y + 4.15],
        [x, y + 8.3],
        [x - 7.3, y + 4.15],
      ];
      tiles.polygon(pts, [200, 120, 40], 0.45);
    }
  tiles.done("primitives", "iso tiles");

  for (const v of ODD_NUMBERS) {
    const s = new Scene(40, 30, [50, 60, 70]);
    const c: RGB = [250, 5, 128];
    for (let i = 0; i < 4; i++) {
      const box: [number, number, number, number] = [3.5, 4.5, 20.2, 10.9];
      box[i] = v;
      s.rect(box, c, 0.3);
      const pts: [number, number][] = [
        [2, 3],
        [30.5, 8.25],
        [12.75, 25],
      ];
      if (i < 3) pts[i]![1] = v;
      s.polygon(pts, c, 0.3);
    }
    // The TypeScript loops never end for circles and lines that are infinite or
    // too far out to count by one.
    if (Number.isNaN(v) || v === 0) {
      s.circle(v, 10, 5, c, 0.3);
      s.circle(10, v, 5, c, 0.3);
      s.circle(10, 10, v, c, 0.3);
      s.line([v, 3, 20, 20], c, 0.3);
      s.line([3, 3, 20, v], c, 0.3);
    }
    s.text(v, 3, "AB", c, 1);
    s.text(3, v, "AB", c, 1);
    s.text(3, 3, "AB", c, v);
    s.label(5, 5, "AB", c, v, [1, 2, 3], 0.55);
    s.done("primitives", `odd number ${v}`);
  }

  for (const step of [1, 2, 1.5, 0.7, 3.3]) {
    const s = new Scene(420, 60, [10, 20, 30]);
    const ascii = String.fromCharCode(
      ...Array.from({ length: 95 }, (_, i) => 32 + i)
    );
    s.text(1.3, 2.6, ascii.slice(0, 48), [255, 255, 255], step);
    s.text(1.3, 30.4, ascii.slice(48), [255, 200, 0], step);
    s.done("primitives", `every ASCII character at scale ${step}`);
  }

  // Characters whose uppercase form is longer move the text after them.
  const sweeps = [
    [0x80, 0x3000],
    [0xa000, 0xac00],
    [0xf900, 0x10000],
    [0x10000, 0x20000],
  ] as const;
  for (const [from, to] of sweeps)
    for (let at = from; at < to; at += 128) {
      const s = new Scene(6 * 128 * 3 + 12, 7, [0, 0, 0]);
      let text = "";
      for (let c = at; c < Math.min(at + 128, to); c++) {
        const one = String.fromCodePoint(c);
        if (!hasNewerCase(one)) text += one;
      }
      s.text(0, 0, `${text}X`, [255, 255, 255], 1);
      s.done("Unicode text", `text from U+${at.toString(16)}`);
      script.op("w").text(text).num(1.25);
      expectNumber("text size", "text_width", Canvas.textWidth(text, 1.25));
    }

  const count = option("scenes", 600);
  for (let i = 0; i < count; i++) {
    const s = new Scene(whole(1, 160), whole(1, 120), color());
    const shapes = whole(1, 40);
    for (let k = 0; k < shapes; k++) drawSomething(s);
    for (let k = 0; k < 5; k++)
      s.get(whole(0, s.width - 1), whole(0, s.height - 1));
    s.done("random scenes", `random scene ${i}`);
  }

  // Sizes that stress the encoder: empty, thin, and larger than its window.
  for (const [w, h] of [
    [0, 0],
    [0, 5],
    [5, 0],
    [1, 1],
    [1, 300],
    [300, 1],
    [1024, 768],
  ] as const) {
    const s = new Scene(w, h, [3, 2, 1]);
    const noise = Math.min(w * h, 60_000);
    for (let i = 0; i < noise; i++)
      s.pixel(whole(0, w - 1), whole(0, h - 1), color(), 1);
    s.done("PNG sizes", `${w}x${h}`);
  }
}

// --- Plain functions -------------------------------------------------------

function numberCases(): void {
  const values = [...ODD_NUMBERS, BELOW_HALF, -BELOW_HALF, 0.5, -0.5, 0];
  values.push(1.5, 2.5, -1.5, -2.5, 5e-324, -5e-324, 2 ** 52 - 0.5);
  values.push(0.5 - 2 ** -54, -(2 ** 52) + 0.5, 4503599627370497, 1e15 + 0.5);
  for (let i = 0; i < 20_000; i++) {
    const x = between(-300, 300);
    values.push(x, Math.floor(x) + 0.5, x * 1e13);
  }
  for (const v of values) {
    script.op("r").num(v);
    expectNumber("js_round", `js_round(${v})`, Math.round(v));
  }

  const factors = [...ODD_NUMBERS, 0, 0.5, 0.62, 0.72, 0.88, 1, 1.12, -1];
  for (let i = 0; i < 200; i++) factors.push(between(-0.2, 2.5));
  for (const f of factors)
    for (let v = 0; v < 256; v += 3) {
      const c: RGB = [v, v + 1 > 255 ? 0 : v + 1, 255 - v];
      script.op("h").color(c).num(f);
      const want = new Uint8Array(shade(c, f));
      expectBytes("shade", `shade ${c.join()} by ${f}`, want);
      const other = color();
      script.op("m").color(c).color(other).num(f);
      // A channel out of range wraps, as it does once drawn.
      const mixed = new Uint8Array(mix(c, other, f));
      expectBytes("mix", `mix ${c.join()} and ${other.join()} by ${f}`, mixed);
    }

  for (let i = 0; i < 2000; i++) {
    const text = words();
    const s = scale();
    script.op("w").text(text).num(s).op("H").num(s);
    const width = Canvas.textWidth(text, s);
    expectNumber("text size", `text_width(${text}, ${s})`, width);
    expectNumber("text size", `text_height(${s})`, Canvas.textHeight(s));
  }
}

// --- Block styles ----------------------------------------------------------

const SHAPES: readonly BlockShape[] = [
  "cube",
  "slab_bottom",
  "slab_top",
  "flat",
  "plant",
  "post",
  "none",
];

function section(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`block-style.ts has no ${start}`);
  return source.slice(from, to);
}

/** Every block name that any Bedrock version in minecraft-data knows. */
async function realBlocks(): Promise<Set<string>> {
  const root = join(
    REPO,
    "node_modules/minecraft-data/minecraft-data/data/bedrock"
  );
  const names = new Set<string>();
  for (const version of readdirSync(root)) {
    for (const file of ["blocks.json", "blockStates.json"]) {
      const source = Bun.file(join(root, version, file));
      if (!(await source.exists())) continue;
      const rows = (await source.json()) as { name: string }[];
      for (const { name } of rows) names.add(name.replace(/^minecraft:/, ""));
    }
  }
  return names;
}

async function styleCases(): Promise<Record<string, number>> {
  const source = await readFile(
    join(REPO, "src/utils/render/block-style.ts"),
    "utf8"
  );
  const keys = (start: string) =>
    [...section(source, start, "\n};").matchAll(/^ {2}(\w+): [[{]/gm)].map(
      (m) => m[1]!
    );
  const exact = keys("const EXACT");
  const dyes = keys("const DYE:");
  const clay = keys("const TERRACOTTA");
  const woods = keys("const WOOD:");
  // Every plain word inside the patterns, so that each alternative is met.
  const patterns = [
    section(source, "const DYE_RE", "function strip"),
    section(source, "const KEYWORDS", "const colorCache"),
    section(source, "const NONE_RE", "/** Coarse render shape"),
    section(source, "function dyeFamily", "/** Look up"),
  ].join("\n");
  const parts = [...new Set(patterns.match(/[a-z_]{3,}/g))];

  const real = await realBlocks();
  const made = new Set<string>();
  const materials = [...exact, ...dyes, ...clay, ...woods, ...parts];
  const endings = ["stairs", "double_slab", "slab", "wall", "fence"];
  endings.push("fence_gate", "pressure_plate", "button", "door", "trapdoor");
  endings.push("block", "log", "wood", "stem", "hyphae", "leaves", "ore");
  endings.push("terracotta", "glazed_terracotta", "wool", "carpet", "planks");
  endings.push("concrete", "concrete_powder", "stained_glass", "sapling", "");
  for (const m of materials) {
    made.add(m);
    for (const e of endings) {
      made.add(`${m}_${e}`);
      made.add(`${m}${e}`);
      made.add(`stripped_${m}_${e}`);
      made.add(`smooth_${m}_${e}`);
    }
  }
  for (const d of dyes) for (const p of parts) made.add(`${d}_${p}`);
  for (let i = 0; i < 20_000; i++)
    made.add(
      Array.from({ length: whole(1, 4) }, () => pick(materials)).join(
        pick(["_", "_", ""])
      )
    );
  for (const odd of [
    "",
    "_",
    "mcp:unknown",
    "minecraft:",
    "minecraft:minecraft:dirt",
    "minecraft:mcp:unknown",
    "Minecraft:dirt",
    "mod:dirt",
    "light_",
    "light_blue",
    "light_blue_",
    "light_green_wool",
    "red_",
    "red__wool",
    "red_bed\n",
    "red_bed\r",
    "red_\u2028bed",
    "red_bed\u2029",
    "red_\u0085bed",
    "cave_vines",
    "cave_vines_body_with_berries",
    "cave_vines\nx",
    "light_block_",
    "light_block_0",
    "light_block_15",
    "light_block_1a",
    "light_block_\u0661",
    "oak",
    "oak_block",
    "x_oak_block",
    "pale_oak_block",
    "\u00e9t\u00e9",
    "\u{1f600}",
    "a\u{10ffff}b",
    "\uffff",
    // Names that every JavaScript object has.
    "constructor",
    "constructor_slab",
    "toString",
    "__proto__",
    "hasOwnProperty",
  ])
    made.add(odd);

  const ids = new Set<string>();
  for (const name of [...real, ...made]) {
    ids.add(name);
    ids.add(`minecraft:${name}`);
  }
  for (const id of ids) {
    script.op("s").text(id);
    const bottom = blockShape(id, { top_slot_bit: false });
    const top = blockShape(id, { top_slot_bit: true });
    const alsoTop = blockShape(id, { "minecraft:vertical_half": "top" });
    if (blockShape(id) !== bottom || top !== alsoTop)
      throw new Error(`${id}: unexpected use of the block states`);
    const want = [
      ...blockColor(id),
      ...blockSideColor(id),
      ...terrainSideColor(id),
      SHAPES.indexOf(bottom),
      SHAPES.indexOf(top),
      Number(isTranslucent(id)),
      Number(isWater(id)),
    ];
    const what = `style of ${JSON.stringify(id)}`;
    expectBytes("block styles", what, new Uint8Array(want));
  }
  return {
    "table keys": new Set([...exact, ...dyes, ...clay, ...woods]).size,
    "minecraft-data blocks": real.size,
    "made-up names": made.size,
    "ids with and without the prefix": ids.size,
  };
}

// --- Run -------------------------------------------------------------------

async function run(command: string[], cwd: string, input?: Uint8Array) {
  const child = Bun.spawn(command, {
    cwd,
    stdin: input ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new Error(
      `${command[0]} exited ${code}: ${stderr}${new TextDecoder().decode(stdout.slice(0, 4000))}`
    );
  return new Uint8Array(stdout);
}

/** Blood 0.0.23 only builds the entry point that the manifest names. */
async function buildDriver(dir: string): Promise<string> {
  for (const file of ["canvas", "png", "style", "parity/foundation"])
    await copyFile(
      join(PROJECT, `${file}.blood`),
      join(dir, `${file.replace("parity/", "")}.blood`)
    );
  writeFileSync(
    join(dir, "package.blood"),
    'Package {\n    name: "bridge"\n    entry: "bridge.parity.main"\n    toolchain: "0.0.23"\n}\n'
  );
  await run(buildCommand(dir), dir);
  return join(dir, "driver");
}

let since = performance.now();
function mark(what: string): void {
  console.log(`${what}: ${Math.round(performance.now() - since)} ms`);
  since = performance.now();
}

numberCases();
canvasCases();
const styles = await styleCases();

mark("TypeScript side");
const dir = mkdtempSync(join(tmpdir(), "blood-parity-"));
let output: Uint8Array;
try {
  output = await run([await buildDriver(dir)], dir, script.bytes());
} finally {
  rmSync(dir, { recursive: true, force: true });
}

mark("Blood side, with its build");
const results = new Map<string, { compared: number; wrong: string[] }>();
const out = new Output(output);
for (const check of checks) {
  const row = results.get(check.group) ?? { compared: 0, wrong: [] };
  results.set(check.group, row);
  row.compared++;
  const wrong = check.run(out);
  if (wrong !== null) row.wrong.push(wrong);
}
out.finish();
mark("comparison");

let failed = false;
for (const [group, { compared, wrong }] of results) {
  console.log(`${group}: ${compared} compared, ${wrong.length} different`);
  for (const line of wrong.slice(0, 5)) console.log(`  ${line}`);
  failed ||= wrong.length > 0;
}
console.log(`pixels: ${totals.pixels}`);
console.log(
  `PNG bytes: ${totals.bloodPng} from Blood, ${totals.nodePng} from zlib`
);
for (const [what, n] of Object.entries(styles)) console.log(`${what}: ${n}`);
if (failed) process.exit(1);
