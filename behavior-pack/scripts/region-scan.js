export function regionScanLayout(from, to, offset, count) {
    if (!from || !to)
        throw new Error("scan_region requires from/to");
    for (const p of [from, to]) {
        if (![p.x, p.y, p.z].every(Number.isSafeInteger) ||
            Math.abs(p.x) > 30000000 ||
            Math.abs(p.z) > 30000000 ||
            p.y < -64 ||
            p.y > 319)
            throw new Error("scan_region requires valid integer world bounds");
    }
    if (from.x > to.x || from.y > to.y || from.z > to.z)
        throw new Error("scan_region requires ordered bounds");
    const width = to.x - from.x + 1;
    const depth = to.z - from.z + 1;
    const volume = width * depth * (to.y - from.y + 1);
    if (!Number.isSafeInteger(volume) || volume > 32768)
        throw new Error("scan_region volume exceeds 32768 cells");
    if (offset === undefined ||
        count === undefined ||
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(count) ||
        offset < 0 ||
        count < 1 ||
        count > 2048 ||
        offset + count > volume)
        throw new Error("scan_region requires an in-bounds slice of 1..2048 cells");
    return { from, to, width, depth, offset, count };
}
export function regionLocation(layout, index) {
    const linear = layout.offset + index;
    return {
        x: layout.from.x + (linear % layout.width),
        y: layout.from.y + Math.floor(linear / (layout.width * layout.depth)),
        z: layout.from.z + (Math.floor(linear / layout.width) % layout.depth),
    };
}
export class RegionPalette {
    constructor() {
        this.palette = [];
        this.indices = [];
        this.keys = new Map();
    }
    add(sample) {
        if (!sample) {
            this.indices.push(-1);
            return;
        }
        const states = Object.fromEntries(Object.entries(sample.states).sort(([a], [b]) => a.localeCompare(b)));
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
