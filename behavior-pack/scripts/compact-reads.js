import { SCAN_LIMITS } from "./scan-limits.js";
import { regionLocation, regionScanLayout } from "./region-scan.js";
/** A compact heightmap is one horizontal slice in x-fastest order.
 * Sparse retries continue to carry explicit coordinates. */
export function surfaceLocations(task) {
    if (!task.compact)
        return task.columns ?? [];
    const layout = regionScanLayout(task.from, task.to, task.offset, task.count);
    if (layout.from.y !== layout.to.y ||
        layout.from.y !== task.yMax ||
        layout.width * layout.depth > SCAN_LIMITS.MAX_HEIGHTMAP_COLUMNS ||
        layout.count > SCAN_LIMITS.COMPACT_SURFACE_BATCH)
        throw new Error("Invalid heightmap slice");
    return Array.from({ length: layout.count }, (_, i) => regionLocation(layout, i));
}
export function encodeSurface(columns, offset) {
    const palette = [];
    const lookup = new Map();
    const indices = columns.map(({ y, blockName, groundY, groundBlock }) => {
        if (y === null || blockName === null)
            return -1;
        const key = y + "|" + blockName + "|" + (groundY ?? "") + "|" + (groundBlock ?? "");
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
    constructor(compact = false) {
        this.compact = compact;
        this.rays = [];
        this.empty = 0;
    }
    miss(glass) {
        if (this.compact && !glass)
            this.empty++;
        else
            this.hit(0, glass, 0, 0, 0, 0);
    }
    hit(index, face, x, y, z, distance) {
        if (this.empty)
            this.flush();
        this.rays.push(index, face, x, y, z, distance);
    }
    flush() {
        if (this.empty)
            this.rays.push(-this.empty);
        this.empty = 0;
        return this.rays;
    }
}
