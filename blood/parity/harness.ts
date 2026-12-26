/** What the parity checks for whole pictures share: a wire format, a build and PNG reading. */

import "./steady.js";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { copyFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { crc32, inflateSync } from "node:zlib";
import type { RGB } from "../../src/utils/render/canvas.js";
import type {
  SceneEntity,
  ScenePlayer,
  TerrainViewInput,
  VoxelView,
} from "../../src/utils/render/views.js";

/** The part of `VoxelViewInput` that the Blood renderer takes. */
export interface PackedScene {
  origin: { x: number; y: number; z: number };
  size: [number, number, number];
  packed: {
    indices: Uint16Array;
    palette: {
      block: string;
      states: Record<string, string | number | boolean>;
    }[];
  };
  views: readonly VoxelView[];
  crop?: {
    x0: number;
    y0: number;
    z0: number;
    x1: number;
    y1: number;
    z1: number;
  };
  cutY?: number;
  player?: ScenePlayer;
  entities?: SceneEntity[];
}

const PROJECT = join(import.meta.dir, "..");

export function option(name: string, fallback: number): number {
  const found = process.argv.find((a) => a.startsWith(`--${name}=`));
  return found ? Number(found.slice(name.length + 3)) : fallback;
}

// --- Wire format -----------------------------------------------------------

/** Writes what `parity/views.blood` reads. Numbers travel as raw little-endian `f64`. */
export class Script {
  private readonly parts: Uint8Array[] = [];

  op(code: string): this {
    this.parts.push(new TextEncoder().encode(code));
    return this;
  }
  num(...values: number[]): this {
    this.parts.push(new Uint8Array(new Float64Array(values).buffer));
    return this;
  }
  flag(on: boolean): this {
    this.parts.push(new Uint8Array([on ? 1 : 0]));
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
  words(values: Uint16Array): this {
    this.count(values.length);
    this.parts.push(new Uint8Array(values.slice().buffer));
    return this;
  }
  text(s: string): this {
    const bytes = new TextEncoder().encode(s);
    this.count(bytes.length).parts.push(bytes);
    return this;
  }
  /** A flag, then the value when there is one. */
  maybe<T>(value: T | undefined, write: (value: T) => unknown): this {
    this.flag(value !== undefined);
    if (value !== undefined) write(value);
    return this;
  }
  list<T>(values: readonly T[], write: (value: T) => unknown): this {
    this.count(values.length);
    for (const value of values) write(value);
    return this;
  }
  entity(e: SceneEntity): this {
    const look = e.visual ?? {};
    const worn = look.equipment ?? {};
    const num = (n: number) => this.num(n);
    const text = (s: string) => this.text(s);
    this.text(e.typeId).num(e.x, e.y, e.z);
    this.maybe(look.yaw, num).maybe(look.width, num).maybe(look.height, num);
    this.flag(look.baby ?? false).maybe(look.color, num);
    this.flag(look.sheared ?? false);
    this.maybe(worn.head, text).maybe(worn.chest, text).maybe(worn.legs, text);
    this.maybe(worn.feet, text).maybe(worn.mainhand, text);
    return this.maybe(worn.offhand, text);
  }
  player(p: ScenePlayer | undefined): this {
    return this.maybe(p, ({ x, y, z, yaw }) =>
      this.num(x, y, z).maybe(yaw, (n) => this.num(n))
    );
  }
  voxels(s: PackedScene): this {
    this.num(s.origin.x, s.origin.y, s.origin.z, ...s.size);
    this.words(s.packed.indices);
    this.list(s.packed.palette, ({ block, states }) =>
      this.text(block).flag(
        states.top_slot_bit === true ||
          states["minecraft:vertical_half"] === "top"
      )
    );
    this.list(s.views, (view) => this.text(view));
    this.maybe(s.crop, (c) => this.num(c.x0, c.y0, c.z0, c.x1, c.y1, c.z1));
    this.maybe(s.cutY, (y) => this.num(y)).player(s.player);
    return this.list(s.entities ?? [], (e) => this.entity(e));
  }
  terrain(s: TerrainViewInput): this {
    this.num(s.bounds.x, s.bounds.z, s.bounds.x2, s.bounds.z2);
    this.list(s.columns, (c) => {
      this.num(c.x, c.z);
      this.maybe(c.y ?? undefined, (y) => this.num(y));
      this.maybe(c.blockName ?? undefined, (id) => this.text(id));
      this.maybe(c.groundY, (y) => this.num(y));
      this.maybe(c.groundBlock, (id) => this.text(id));
    });
    this.list(s.views, (view) => this.text(view)).player(s.player);
    this.list(s.entities ?? [], (e) => this.entity(e));
    return this.list(s.regions ?? [], (r) => {
      this.text(r.label).num(r.x0, r.z0, r.x1, r.z1);
      this.maybe(r.color, (c) => this.color(c));
    });
  }
  bytes(): Uint8Array {
    return Buffer.concat(this.parts);
  }
}

export class Output {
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
  count(): number {
    return Number(new BigUint64Array(this.take(8).slice().buffer)[0]!);
  }
  blob(): Uint8Array {
    return this.take(this.count());
  }
  text(): string {
    return new TextDecoder().decode(this.blob());
  }
  finish(): void {
    if (this.at !== this.data.length)
      throw new Error("Blood output has extra bytes");
  }
}

// --- Results ---------------------------------------------------------------

/** Counts comparisons by group and keeps the first few differences of each. */
export class Report {
  private readonly groups = new Map<
    string,
    { compared: number; wrong: string[] }
  >();

  /** `problem` is null when both sides agree. */
  add(group: string, problem: string | null): void {
    const row = this.groups.get(group) ?? { compared: 0, wrong: [] };
    this.groups.set(group, row);
    row.compared++;
    if (problem !== null) row.wrong.push(problem);
  }
  /** Prints every group and says whether all of them agree. */
  print(): boolean {
    let clean = true;
    for (const [group, { compared, wrong }] of this.groups) {
      console.log(`${group}: ${compared} compared, ${wrong.length} different`);
      for (const line of wrong.slice(0, 5)) console.log(`  ${line}`);
      clean &&= wrong.length === 0;
    }
    return clean;
  }
}

// --- PNG -------------------------------------------------------------------

export interface Picture {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/** Reads the 8-bit RGB files with Up-filtered rows that both encoders write. */
export function decodePng(file: Uint8Array): Picture {
  const view = new DataView(file.buffer, file.byteOffset, file.length);
  if (view.getUint32(0) !== 0x89504e47) throw new Error("not a PNG");
  const idat: Uint8Array[] = [];
  let width = 0;
  let height = 0;
  for (let at = 8; at < file.length;) {
    const length = view.getUint32(at);
    const type = new TextDecoder().decode(file.subarray(at + 4, at + 8));
    const body = file.subarray(at + 8, at + 8 + length);
    if (
      crc32(file.subarray(at + 4, at + 8 + length)) !==
      view.getUint32(at + 8 + length)
    )
      throw new Error(`bad CRC in ${type}`);
    if (type === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
    }
    if (type === "IDAT") idat.push(body);
    at += 12 + length;
  }
  const stride = width * 3;
  const rows = inflateSync(Buffer.concat(idat));
  if (rows.length !== (stride + 1) * height)
    throw new Error("wrong amount of image data");
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    if (rows[y * (stride + 1)] !== 2) throw new Error("not an Up filter");
    for (let i = 0; i < stride; i++) {
      const above = y ? pixels[(y - 1) * stride + i]! : 0;
      pixels[y * stride + i] = rows[y * (stride + 1) + 1 + i]! + above;
    }
  }
  return { width, height, pixels };
}

// --- Running Blood ---------------------------------------------------------

/** Files of the bridge itself. Its unit tests and the drivers of `parity/` are not in it. */
const isPartOfBridge = (file: string) =>
  /\.(?:blood|lock)$/.test(file) && !file.endsWith("_tests.blood");

/**
 * The bridge that a script compares: the path that it was given, or `bridge` beside the sources. The
 * latter must not be older than any source, because differences from an old bridge say nothing.
 * Otherwise the script ends here.
 */
export function bridgeExecutable(given: string | undefined): string {
  const usual = join(PROJECT, "bridge");
  const path = given === undefined ? usual : resolve(given);
  const stop = (why: string): never => {
    process.stderr.write(
      `${path} ${why}\nBuild it first, in ${PROJECT}:\n    blood build -o bridge\n`
    );
    process.exit(1);
  };
  if (!existsSync(path)) return stop("does not exist.");
  if (path !== usual) return path;
  const built = statSync(path).mtimeMs;
  const newer = readdirSync(PROJECT).find(
    (file) =>
      isPartOfBridge(file) && statSync(join(PROJECT, file)).mtimeMs > built
  );
  return newer ? stop(`is older than ${newer}.`) : path;
}

/**
 * A bridge that a script was given and that asks the fake decision service. The usual one would send
 * the questions of a script to the real service, so the script ends here instead.
 */
export function bridgeWithFakeService(path: string): string {
  // The name of the setting that says where the fake service is. See goals.blood.
  if (existsSync(path) && readFileSync(path).includes("PARITY_JEV_URL"))
    return path;
  process.stderr.write(
    `${path} does not ask the fake decision service. Leave --bridge out, or make a bridge that does:\n    bun parity/goals-real.ts build PATH\n`
  );
  process.exit(1);
}

/**
 * Builds the package in a throwaway directory. Its store goes there too. Otherwise Blood puts one into
 * the cache of the user for every such directory, and never removes it.
 */
export const buildCommand = (dir: string): string[] => [
  "blood",
  "--db",
  join(dir, "store"),
  "build",
  "-o",
  join(dir, "driver"),
];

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

/**
 * Builds a package from the renderer, the geometry and some files of `parity/` outside the
 * checkout, and gives the path of its executable to `use`. `entry` is the function to run. With
 * `whole`, the package has the rest of the bridge too.
 * Blood 0.0.23 only builds the entry point that the manifest names.
 */
export async function withExecutable<T>(
  entry: string,
  drivers: string[],
  use: (executable: string, dir: string) => Promise<T>,
  whole = false
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "blood-parity-"));
  try {
    const sources = [...new Bun.Glob("*.blood").scanSync(PROJECT)].filter(
      (file) => file !== "package.blood" && !file.endsWith("_tests.blood")
    );
    for (const file of sources) {
      const text = await Bun.file(join(PROJECT, file)).text();
      if (whole || /^namespace bridge\.(?:render|geometry)$/m.test(text))
        await copyFile(join(PROJECT, file), join(dir, file));
    }
    for (const file of drivers)
      await copyFile(
        join(PROJECT, "parity", `${file}.blood`),
        join(dir, `parity_${file}.blood`)
      );
    const manifest = await Bun.file(join(PROJECT, "package.blood")).text();
    if (whole)
      await copyFile(join(PROJECT, "package.lock"), join(dir, "package.lock"));
    writeFileSync(
      join(dir, "package.blood"),
      whole
        ? manifest.replace('"bridge.main"', `"${entry}"`)
        : `Package {\n    name: "bridge"\n    entry: "${entry}"\n    toolchain: "0.0.23"\n}\n`
    );
    await run(buildCommand(dir), dir);
    return await use(join(dir, "driver"), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `withExecutable` for a program that reads its input once and answers. */
export function withDriver<T>(
  entry: string,
  drivers: string[],
  use: (run: (input: Uint8Array) => Promise<Uint8Array>) => Promise<T>,
  whole = false
): Promise<T> {
  return withExecutable(
    entry,
    drivers,
    (executable, dir) => use((input) => run([executable], dir, input)),
    whole
  );
}

export interface Part {
  name: string;
  args: string[];
  env?: Record<string, string | undefined>;
}

/**
 * Runs parts of a script in processes of their own, prints their reports, and says whether all passed.
 * A small machine gets fewer at once, because each part runs two bridges and compares when things
 * happen.
 *
 * A part that fails runs once more, alone. A real difference is there again, while something that was
 * only late on a busy machine is not. The first report stays in the output.
 */
export async function runParts(
  script: string,
  parts: Part[],
  atOnce = Infinity
): Promise<boolean> {
  const cores = availableParallelism();
  const room = cores >= 8 ? Infinity : Math.max(1, Math.floor(cores / 2));
  const run = async ({ args, env }: Part) => {
    const child = Bun.spawn([process.execPath, script, ...args], {
      env: env ?? process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    console.log(`${out}${err}`.trimEnd());
    return code === 0;
  };
  const waiting = [...parts];
  const failed: Part[] = [];
  const work = async () => {
    for (let part = waiting.shift(); part; part = waiting.shift())
      if (!(await run(part))) failed.push(part);
  };
  const workers = Math.min(atOnce, room, parts.length);
  await Promise.all(Array.from({ length: workers }, work));
  let clean = true;
  for (const part of failed) {
    console.log(`AGAIN: ${part.name} failed, and runs once more alone`);
    clean = (await run(part)) && clean;
  }
  return clean;
}
