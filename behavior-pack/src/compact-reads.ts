import { SCAN_LIMITS } from "./scan-limits.js";
import { regionLocation, regionScanLayout } from "./region-scan.js";
import type { TaskBlockQueryOp } from "./task-protocol.js";

/** A compact heightmap is one horizontal slice in x-fastest order.
 * Sparse retries continue to carry explicit coordinates. */
export function surfaceLocations(task: TaskBlockQueryOp) {
  if (!task.compact) return task.columns ?? [];
  const layout = regionScanLayout(task.from, task.to, task.offset, task.count);
  if (
    layout.from.y !== layout.to.y ||
    layout.from.y !== task.yMax ||
    layout.width * layout.depth > SCAN_LIMITS.MAX_HEIGHTMAP_COLUMNS ||
    layout.count > SCAN_LIMITS.COMPACT_SURFACE_BATCH
  )
    throw new Error("Invalid heightmap slice");
  return Array.from({ length: layout.count }, (_, i) =>
    regionLocation(layout, i)
  );
}

export function encodeSurface(
  columns: readonly {
    y: number | null;
    blockName: string | null;
    groundY?: number;
    groundBlock?: string;
  }[],
  offset: number
) {
  const palette: {
    y: number;
    blockName: string;
    groundY?: number;
    groundBlock?: string;
  }[] = [];
  const lookup = new Map<string, number>();
  const indices = columns.map(({ y, blockName, groundY, groundBlock }) => {
    if (y === null || blockName === null) return -1;
    const key =
      y + "|" + blockName + "|" + (groundY ?? "") + "|" + (groundBlock ?? "");
    let index = lookup.get(key);
    if (index === undefined) {
      index = palette.length;
      lookup.set(key, index);
      palette.push({
        y,
        blockName,
        ...(groundY !== undefined && groundBlock !== undefined
          ? { groundY, groundBlock }
          : {}),
      });
    }
    return index;
  });
  return { offset, count: columns.length, palette, indices };
}

/** Negative palette slots denote a run of empty rays. Glass misses carry
 * a face flag and must keep all six fields. */
export class ViewRays {
  readonly rays: number[] = [];
  private empty = 0;
  constructor(private compact = false) {}
  miss(glass: number) {
    if (this.compact && !glass) this.empty++;
    else this.hit(0, glass, 0, 0, 0, 0);
  }
  hit(
    index: number,
    face: number,
    x: number,
    y: number,
    z: number,
    distance: number
  ) {
    if (this.empty) this.flush();
    this.rays.push(index, face, x, y, z, distance);
  }
  flush() {
    if (this.empty) this.rays.push(-this.empty);
    this.empty = 0;
    return this.rays;
  }
}
