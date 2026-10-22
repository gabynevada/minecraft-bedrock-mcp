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
  if (!Number.isSafeInteger(volume) || volume > 32768)
    throw new Error("scan_region volume exceeds 32768 cells");
  if (
    offset === undefined ||
    count === undefined ||
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(count) ||
    offset < 0 ||
    count < 1 ||
    count > 2048 ||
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

interface Sample {
  block: string;
  states: Record<string, string | number | boolean>;
}

export class RegionPalette {
  readonly palette: Sample[] = [];
  readonly indices: number[] = [];
  private readonly keys = new Map<string, number>();

  add(sample: Sample | null): void {
    if (!sample) {
      this.indices.push(-1);
      return;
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
    }
    this.indices.push(index);
  }
}
