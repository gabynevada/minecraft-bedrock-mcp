import { SCAN_LIMITS } from "./scan-limits.js";
/** Compact, bounded region reads. Coordinates are implicit: x, then z, then y. */
interface Point {
  x: number;
  y: number;
  z: number;
}

export interface RegionScanLayout {
  from: Point;
  to: Point;
  width: number;
  depth: number;
  offset: number;
  count: number;
}

export function regionScanLayout(
  from: Point | undefined,
  to: Point | undefined,
  offset: number | undefined,
  count: number | undefined
): RegionScanLayout {
  if (!from || !to) throw new Error("scan_region requires from/to");
  for (const p of [from, to]) {
    if (
      ![p.x, p.y, p.z].every(Number.isSafeInteger) ||
      Math.abs(p.x) > 30000000 ||
      Math.abs(p.z) > 30000000 ||
      p.y < -64 ||
      p.y > 319
    )
      throw new Error("scan_region requires valid integer world bounds");
  }
  if (from.x > to.x || from.y > to.y || from.z > to.z)
    throw new Error("scan_region requires ordered bounds");
  const width = to.x - from.x + 1;
  const depth = to.z - from.z + 1;
  const volume = width * depth * (to.y - from.y + 1);
  if (!Number.isSafeInteger(volume) || volume > SCAN_LIMITS.MAX_VOLUME_CELLS)
    throw new Error("scan_region volume exceeds 32768 cells");
  if (
    offset === undefined ||
    count === undefined ||
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(count) ||
    offset < 0 ||
    count < 1 ||
    count > SCAN_LIMITS.REGION_BATCH ||
    offset + count > volume
  )
    throw new Error("scan_region requires an in-bounds slice of 1..2048 cells");
  return { from, to, width, depth, offset, count };
}

export function regionLocation(layout: RegionScanLayout, index: number): Point {
  const linear = layout.offset + index;
  return {
    x: layout.from.x + (linear % layout.width),
    y: layout.from.y + Math.floor(linear / (layout.width * layout.depth)),
    z: layout.from.z + (Math.floor(linear / layout.width) % layout.depth),
  };
}

/** Validate the entire selection before the first native read. */
export function regionSelection(
  count: number,
  ranges?: [number, number][]
): number[] | undefined {
  if (ranges === undefined) return undefined;
  if (!Array.isArray(ranges) || !ranges.length || ranges.length > count)
    throw new Error("Invalid region ranges");
  const selected: number[] = [];
  let end = 0;
  for (const pair of ranges) {
    if (!Array.isArray(pair) || pair.length !== 2)
      throw new Error("Invalid region range");
    const [start, length] = pair;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(length) ||
      start < end ||
      length < 1 ||
      start + length > count
    )
      throw new Error("Invalid region range");
    end = start + length;
    for (let i = start; i < end; i++) selected.push(i);
  }
  return selected;
}

/** Only a span covering its entire bounding box can use a box predicate. */
export function regionBox(
  layout: RegionScanLayout,
  start = 0,
  count = layout.count - start
) {
  const from = regionLocation(layout, start),
    to = regionLocation(layout, start + count - 1);
  if (
    from.x > to.x ||
    from.z > to.z ||
    (to.x - from.x + 1) * (to.y - from.y + 1) * (to.z - from.z + 1) !== count
  )
    return undefined;
  return { from, to };
}

/** An x/z/y slice has at most two partial rows, two partial layers of
 * whole rows, and one stack of complete layers, in traversal order. */
function boxLength(layout: RegionScanLayout, start: number) {
  const { width, depth } = layout;
  const layer = width * depth;
  const offset = layout.offset + start;
  const remaining = layout.count - start;
  if (offset % layer === 0 && remaining >= layer)
    return remaining - (remaining % layer);
  if (offset % width === 0 && remaining >= width)
    return Math.min(remaining - (remaining % width), layer - (offset % layer));
  return Math.min(remaining, width - (offset % width));
}

interface Sample {
  block: string;
  states: Record<string, string | number | boolean>;
}

interface Variant {
  index: number;
  stateCount: number;
}

export class RegionPalette {
  readonly palette: Sample[] = [];
  readonly indices: number[] = [];
  private readonly keys = new Map<string, number>();
  private readonly variants = new Map<string, Variant[]>();

  addAir(count: number): void {
    const start = this.indices.length;
    this.add({ block: "minecraft:air", states: {} });
    this.indices.length = start + count;
    this.indices.fill(this.indices[start]!, start + 1);
  }

  add(sample: Sample | null): void {
    if (!sample) {
      this.indices.push(-1);
      return;
    }
    // Most terrain has very few permutations per type. Compare the complete
    // state map directly before sorting or serializing. Fall back to the
    // canonical key once a type has too many variants for a short scan.
    const variants = this.variants.get(sample.block) ?? [];
    if (variants.length < 8) {
      const names = Object.keys(sample.states);
      for (const variant of variants) {
        if (names.length !== variant.stateCount) continue;
        const states = this.palette[variant.index]!.states;
        if (names.every((name) => sample.states[name] === states[name])) {
          this.indices.push(variant.index);
          return;
        }
      }
    }
    const states = Object.fromEntries(
      Object.entries(sample.states).sort(([a], [b]) => a.localeCompare(b))
    );
    const key = JSON.stringify([sample.block, states]);
    let index = this.keys.get(key);
    if (index === undefined) {
      index = this.palette.length;
      this.keys.set(key, index);
      this.palette.push({ block: sample.block, states });
      if (variants.length < 8) {
        variants.push({ index, stateCount: Object.keys(states).length });
        this.variants.set(sample.block, variants);
      }
    }
    this.indices.push(index);
  }
}

/** The predicate must confirm ordinary air over a fully loaded cuboid.
 * Sparse retries keep their exact selection and never probe intervening cells. */
export async function readRegionSlice(
  layout: RegionScanLayout,
  selected: number[] | undefined,
  onlyAir: (from: Point, to: Point) => Promise<boolean>,
  readBlock: (point: Point) => Sample | null,
  checkpoint: () => Promise<void> | undefined
): Promise<RegionPalette> {
  const result = new RegionPalette();
  const total = selected?.length ?? layout.count;
  for (let start = 0; start < total;) {
    const count = selected ? total : boxLength(layout, start);
    const box =
      !selected && count >= 128 ? regionBox(layout, start, count) : undefined;
    if (box && (await onlyAir(box.from, box.to))) {
      result.addAir(count);
    } else {
      for (let i = start; i < start + count; i++) {
        if ((i - start) % 16 === 0) {
          const pause = checkpoint();
          if (pause) await pause;
        }
        result.add(readBlock(regionLocation(layout, selected?.[i] ?? i)));
      }
    }
    start += count;
  }
  return result;
}
