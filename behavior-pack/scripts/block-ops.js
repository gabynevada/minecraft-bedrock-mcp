import { SCAN_LIMITS, canProbeUniform } from "./scan-limits.js";
import { surfaceLocations, encodeSurface, ViewRays } from "./compact-reads.js";
import { BlockPermutation, BlockVolume, } from "@minecraft/server";
import { blockDefaults, describeBlock, searchBlocks } from "./block-catalog.js";
import { resolveBlockPermutation } from "./block-permutation.js";
import { validWriteBatch } from "./block-writes.js";
import { regionScanLayout, regionSelection, readRegionSlice, } from "./region-scan.js";
import { probeLoadedRegion } from "./region-readiness.js";
import { getOverworld, workBudget, ok, fail } from "./task-context.js";
// A bounded block-read batch; the bridge awaits each batch before sending more.
const MAX_SCAN_LOCATIONS = SCAN_LIMITS.VOLUME_BATCH;
const MAX_FIND_VOLUME = SCAN_LIMITS.MAX_FIND_VOLUME;
function loadedBlock(loc) {
    try {
        return getOverworld().getBlock(loc);
    }
    catch (error) {
        if (error instanceof Error && error.name === "LocationInUnloadedChunkError")
            return undefined;
        throw error;
    }
}
function readBlock(loc) {
    const block = loadedBlock(loc);
    if (!block)
        return null;
    return { block: block.typeId, states: block.permutation.getAllStates() };
}
const WORLD_MIN_Y = -64;
const WORLD_MAX_Y = 319;
/** Surfaces that getTopmostBlock looks straight through. */
const SEE_THROUGH_SURFACE = /water|lava|leaves/;
const LIQUID = /water|lava/;
/** Deepest liquid column walked when finding a water/lava surface. */
const MAX_LIQUID_DEPTH = 64;
/**
 * The surface of one column as seen from above: the first block a downward
 * ray hits (leaves count; passable plants/torches don't), then any liquid
 * stacked on top of it. getTopmostBlock alone skips water and leaves —
 * ponds read as their floor and trees as bare trunks — so it only supplies
 * the ground under leaves, and serves as the fallback if the raycast is
 * unavailable. BDS 1.26 rays pass through water even with
 * includeLiquidBlocks, hence the explicit walk up through liquid.
 */
function surfaceColumn(x, z, yMax) {
    const dim = getOverworld();
    const top = Math.min(yMax, WORLD_MAX_Y);
    const topmost = () => {
        try {
            return dim.getTopmostBlock({ x, z }, yMax);
        }
        catch {
            return undefined; // unloaded chunk
        }
    };
    const raycast = () => {
        try {
            return dim.getBlockFromRay({ x: x + 0.5, y: top + 0.999, z: z + 0.5 }, { x: 0, y: -1, z: 0 }, {
                includeLiquidBlocks: true,
                includePassableBlocks: false,
                maxDistance: top + 1 - WORLD_MIN_Y,
            })?.block;
        }
        catch {
            return undefined;
        }
    };
    const hit = raycast() ?? topmost();
    if (!hit)
        return { x, z, y: null, blockName: null };
    // Liquid resting on the hit block: its top is the surface, the hit the floor.
    let surface = hit;
    for (let y = hit.location.y + 1; y <= Math.min(top, hit.location.y + MAX_LIQUID_DEPTH); y++) {
        let above;
        try {
            above = dim.getBlock({ x, y, z });
        }
        catch {
            break;
        }
        if (!above || !LIQUID.test(above.typeId))
            break;
        surface = above;
    }
    const col = {
        x,
        z,
        y: surface.location.y,
        blockName: surface.typeId,
    };
    if (surface !== hit && !LIQUID.test(hit.typeId)) {
        col.groundY = hit.location.y;
        col.groundBlock = hit.typeId;
    }
    else if (SEE_THROUGH_SURFACE.test(surface.typeId)) {
        const g = topmost();
        if (g && g.location.y < surface.location.y) {
            col.groundY = g.location.y;
            col.groundBlock = g.typeId;
        }
    }
    return col;
}
/** Direction enum string → wire index (Up, Down, North, South, East, West). */
const FACE_INDEX = {
    Up: 0,
    Down: 1,
    North: 2,
    South: 3,
    East: 4,
    West: 5,
};
/** Blocks a view ray continues through (at most VIEW_SEE_THROUGH times). */
const SEE_THROUGH_VIEW = /glass|^minecraft:ice$|iron_bars/;
const VIEW_SEE_THROUGH = 3;
const MAX_VIEW_RAYS = SCAN_LIMITS.MAX_VIEW_RAYS;
/** Ints per ray on the wire: palette+1 (0 = miss), face (+8 if seen through glass), block x, y, z, distance×10. */
const VIEW_STRIDE = 6;
/**
 * First-person view: one block ray per pixel for rows [rowStart, rowEnd)
 * of a width×height frame. Rays use the real collision shapes (stairs,
 * slabs, fences) and continue through glass so rooms are visible through
 * windows. Returned compactly as a palette + VIEW_STRIDE ints per ray.
 */
async function castView(task) {
    const { eye, forward: f, right: r, up: u } = task;
    const width = task.width ?? 0;
    const height = task.height ?? 0;
    const rowStart = task.rowStart ?? 0;
    const rowEnd = Math.min(task.rowEnd ?? height, height);
    const maxDistance = Math.min(task.maxDistance ?? 64, 160);
    if (!eye ||
        !f ||
        !r ||
        !u ||
        ![width, height, rowStart, rowEnd].every(Number.isSafeInteger) ||
        width < 1 ||
        height < 1 ||
        rowStart < 0 ||
        rowEnd <= rowStart)
        return fail(task.id, "view requires eye, forward, right, up, width, height");
    if (width * (rowEnd - rowStart) > MAX_VIEW_RAYS)
        return fail(task.id, `view capped at ${MAX_VIEW_RAYS} rays per call`);
    if (task.guard && !(await readyBox(task.guard.from, task.guard.to)))
        return ok(task.id, { notReady: true });
    const tanX = task.tanX ?? 1;
    const tanY = task.tanY ?? 0.5625;
    const dim = getOverworld();
    const palette = [];
    const paletteIndex = new Map();
    const output = new ViewRays(task.compact);
    // Preserve the exact projection and ray count, including glass passes.
    // The horizontal contribution is identical across rows of this slice.
    const columns = Array.from({ length: width }, (_, i) => {
        const sx = ((2 * (i + 0.5)) / width - 1) * tanX;
        return { x: f.x + sx * r.x, y: f.y + sx * r.y, z: f.z + sx * r.z };
    });
    for (let j = rowStart; j < rowEnd; j++) {
        const sy = (1 - (2 * (j + 0.5)) / height) * tanY;
        const ux = sy * u.x, uy = sy * u.y, uz = sy * u.z;
        for (let i = 0; i < width; i++) {
            // Checking the native clock for every ray is itself significant work.
            // At most 16 primary rays (64 glass passes) run between checkpoints.
            if ((j * width + i) % 16 === 0) {
                const pause = workBudget.checkpoint();
                if (pause)
                    await pause;
            }
            const column = columns[i];
            let dx = column.x + ux, dy = column.y + uy, dz = column.z + uz;
            const len = Math.hypot(dx, dy, dz) || 1;
            dx /= len;
            dy /= len;
            dz /= len;
            const dir = { x: dx, y: dy, z: dz };
            // Bedrock counts voxel crossings on oblique rays. Give the native
            // traversal enough steps, then enforce the actual spherical range below.
            const crossings = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
            let origin = eye;
            let travelled = 0;
            let throughGlass = 0;
            let found = false;
            for (let pass = 0; pass <= VIEW_SEE_THROUGH; pass++) {
                let hit;
                let typeId = "";
                try {
                    hit = dim.getBlockFromRay(origin, dir, {
                        includeLiquidBlocks: true,
                        includePassableBlocks: true,
                        maxDistance: Math.ceil((maxDistance - travelled) * crossings) + 2,
                    });
                    // A ray can hit a block in a chunk that is present but not ticking.
                    // Its location is readable, but reading its type throws.
                    if (hit)
                        typeId = hit.block.typeId;
                }
                catch {
                    hit = undefined; // unloaded chunk
                }
                if (!hit)
                    break;
                const b = hit.block.location;
                const hp = {
                    x: b.x + hit.faceLocation.x,
                    y: b.y + hit.faceLocation.y,
                    z: b.z + hit.faceLocation.z,
                };
                const seg = Math.hypot(hp.x - origin.x, hp.y - origin.y, hp.z - origin.z);
                if (travelled + seg > maxDistance)
                    break;
                if (pass < VIEW_SEE_THROUGH &&
                    SEE_THROUGH_VIEW.test(typeId) &&
                    !typeId.includes("tinted")) {
                    // Step out of the glass block's cell and keep going.
                    const exit = (p, d, c) => d > 0 ? (c + 1 - p) / d : d < 0 ? (c - p) / d : Infinity;
                    const t = Math.min(exit(hp.x, dx, b.x), exit(hp.y, dy, b.y), exit(hp.z, dz, b.z)) + 0.001;
                    travelled += seg + t;
                    origin = { x: hp.x + dx * t, y: hp.y + dy * t, z: hp.z + dz * t };
                    throughGlass = 8;
                    if (travelled >= maxDistance)
                        break;
                    continue;
                }
                let pi = paletteIndex.get(typeId);
                if (pi === undefined) {
                    pi = palette.length;
                    palette.push(typeId);
                    paletteIndex.set(typeId, pi);
                }
                found = true;
                output.hit(pi + 1, (FACE_INDEX[hit.face] ?? 0) + throughGlass, b.x, b.y, b.z, Math.round((travelled + seg) * 10));
                break;
            }
            if (!found)
                output.miss(throughGlass);
        }
    }
    return ok(task.id, {
        palette,
        ...(task.guard ? { guarded: true } : {}),
        rays: output.flush(),
        stride: VIEW_STRIDE,
        rowStart,
        rowEnd,
    });
}
// Native filters omit unloaded positions when partial results are allowed.
// Require a loaded box and strict native reads, falling back to per-cell
// coverage on unsupported filters or a chunk unloading during the query.
async function readyBox(from, to) {
    const dimension = getOverworld();
    return (await probeLoadedRegion(from, to, (p) => dimension.getBlock(p)?.isValid === true, () => workBudget.checkpoint())).loaded;
}
/** Samples choose a candidate only. A strict native exclusion over
 * the whole loaded box must account for every differing permutation. */
async function compactRegion(from, to, count, sparse) {
    if (!canProbeUniform(from, to, count) || !(await readyBox(from, to)))
        return;
    try {
        const candidate = sparse
            ? {
                x: Math.floor((from.x + to.x) / 2),
                y: Math.floor((from.y + to.y) / 2),
                z: Math.floor((from.z + to.z) / 2),
            }
            : from;
        let permutation = loadedBlock(candidate)?.permutation;
        // If the first and middle cells differ, the last one avoids either
        // single outlier. The filter below still checks the entire volume.
        if (sparse &&
            permutation &&
            !loadedBlock(from)?.permutation.matches(permutation.type.id, permutation.getAllStates()))
            permutation = loadedBlock(to)?.permutation;
        if (!permutation)
            return;
        const block = permutation.type.id;
        const box = new BlockVolume(from, to);
        const filter = block === "minecraft:air"
            ? { excludeTypes: [block] }
            : { excludePermutations: [permutation] };
        const different = getOverworld().containsBlock(box, filter, false);
        if (different === false)
            return {
                offset: 0,
                count,
                uniform: { block, states: permutation.getAllStates() },
            };
        if (!sparse || different !== true)
            return;
        const outside = getOverworld().getBlocks(box, filter, false);
        const positions = [];
        for (const { x, y, z } of outside.getBlockLocationIterator()) {
            if (positions.length >= SCAN_LIMITS.MAX_REGION_EXCEPTIONS)
                return;
            if (x < from.x ||
                x > to.x ||
                y < from.y ||
                y > to.y ||
                z < from.z ||
                z > to.z)
                return;
            positions.push({ x, y, z });
        }
        if (!positions.length)
            return;
        const width = to.x - from.x + 1, depth = to.z - from.z + 1;
        const exceptions = [];
        for (const point of positions) {
            if (exceptions.length % 16 === 0) {
                const pause = workBudget.checkpoint();
                if (pause)
                    await pause;
            }
            const sample = readBlock(point);
            if (!sample)
                return;
            const index = point.x -
                from.x +
                width * (point.z - from.z + depth * (point.y - from.y));
            exceptions.push([index, sample]);
        }
        exceptions.sort(([a], [b]) => a - b);
        return {
            offset: 0,
            count,
            base: { block, states: permutation.getAllStates() },
            exceptions,
        };
    }
    catch {
        // Native filter unsupported or chunk unloaded. Read the requested slice.
    }
    return undefined;
}
async function onlyAir(from, to) {
    if (!(await readyBox(from, to)))
        return false;
    try {
        return (getOverworld().containsBlock(new BlockVolume(from, to), { excludeTypes: ["minecraft:air"] }, false) === false);
    }
    catch {
        return false;
    }
}
async function findLoaded(from, to, block) {
    if (!(await readyBox(from, to)))
        return undefined;
    try {
        const volume = getOverworld().getBlocks(new BlockVolume(from, to), { includeTypes: [block] }, false);
        const matches = [];
        for (const { x, y, z } of volume.getBlockLocationIterator()) {
            if (matches.length % 256 === 0) {
                const pause = workBudget.checkpoint();
                if (pause)
                    await pause;
            }
            matches.push({ x, y, z });
        }
        return matches.sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
    }
    catch {
        return undefined;
    }
}
export async function handleBlockQueryOp(task) {
    try {
        switch (task.op) {
            case "defaults": {
                const blocks = task.blockTypes;
                if (!Array.isArray(blocks) ||
                    !blocks.length ||
                    blocks.length > SCAN_LIMITS.MATERIAL_BATCH ||
                    blocks.some((id) => typeof id !== "string"))
                    return fail(task.id, "Invalid material batch");
                const defaults = [];
                for (const block of blocks) {
                    const pause = workBudget.checkpoint();
                    if (pause)
                        await pause;
                    defaults.push(blockDefaults(block));
                }
                return ok(task.id, { defaults });
            }
            case "describe":
                return ok(task.id, describeBlock(task.blockType ?? ""));
            case "catalog":
                return ok(task.id, searchBlocks(task.prefix, task.offset));
            case "loaded": {
                if (!task.from || !task.to)
                    return fail(task.id, "loaded requires from/to");
                const dimension = getOverworld();
                return ok(task.id, await probeLoadedRegion(task.from, task.to, (location) => dimension.getBlock(location)?.isValid === true, () => workBudget.checkpoint()));
            }
            case "get": {
                if (task.x === undefined ||
                    task.y === undefined ||
                    task.z === undefined) {
                    return fail(task.id, "get requires x, y, z");
                }
                const loc = { x: task.x, y: task.y, z: task.z };
                const r = readBlock(loc);
                if (!r)
                    return ok(task.id, {
                        block: null,
                        states: {},
                        location: loc,
                        loaded: false,
                        unloaded: true,
                    });
                return ok(task.id, { ...r, location: loc, loaded: true });
            }
            case "scan_region": {
                const layout = regionScanLayout(task.from, task.to, task.offset, task.count);
                const selected = regionSelection(layout.count, task.ranges);
                if (task.probeUniform && layout.offset === 0 && !selected) {
                    const { from, to, width, depth } = layout;
                    const proof = await compactRegion(from, to, width * depth * (to.y - from.y + 1), task.probeSparse === true);
                    if (proof)
                        return ok(task.id, proof);
                }
                const result = await readRegionSlice(layout, selected, onlyAir, readBlock, () => workBudget.checkpoint());
                return ok(task.id, {
                    offset: layout.offset,
                    count: layout.count,
                    ...(task.ranges ? { ranges: task.ranges } : {}),
                    palette: result.palette,
                    indices: result.indices,
                });
            }
            case "scan": {
                const locs = task.locations ?? [];
                if (locs.length === 0)
                    return fail(task.id, "scan requires locations");
                if (locs.length > MAX_SCAN_LOCATIONS) {
                    return fail(task.id, `scan capped at ${MAX_SCAN_LOCATIONS} locations per call`);
                }
                const blocks = [];
                for (const [index, l] of locs.entries()) {
                    if (index % 16 === 0) {
                        const pause = workBudget.checkpoint();
                        if (pause)
                            await pause;
                    }
                    const r = readBlock(l);
                    blocks.push({
                        x: l.x,
                        y: l.y,
                        z: l.z,
                        block: r ? r.block : null,
                        states: r ? r.states : {},
                        loaded: r !== null,
                    });
                }
                return ok(task.id, { blocks });
            }
            case "find": {
                if (!task.from || !task.to || !task.blockType) {
                    return fail(task.id, "find requires from, to, blockType");
                }
                const minX = Math.min(task.from.x, task.to.x);
                const maxX = Math.max(task.from.x, task.to.x);
                const minY = Math.min(task.from.y, task.to.y);
                const maxY = Math.max(task.from.y, task.to.y);
                const minZ = Math.min(task.from.z, task.to.z);
                const maxZ = Math.max(task.from.z, task.to.z);
                const volume = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
                if (volume > MAX_FIND_VOLUME) {
                    return fail(task.id, `find volume ${volume} exceeds ${MAX_FIND_VOLUME}`);
                }
                const want = task.blockType.includes(":")
                    ? task.blockType
                    : `minecraft:${task.blockType}`;
                if (volume >= 128) {
                    const found = await findLoaded({ x: minX, y: minY, z: minZ }, { x: maxX, y: maxY, z: maxZ }, want);
                    if (found)
                        return ok(task.id, {
                            matches: found,
                            count: found.length,
                            unknown: 0,
                            complete: true,
                        });
                }
                const matches = [];
                let unknown = 0, read = 0;
                for (let y = minY; y <= maxY; y++) {
                    for (let z = minZ; z <= maxZ; z++) {
                        for (let x = minX; x <= maxX; x++) {
                            if (read++ % 16 === 0) {
                                const pause = workBudget.checkpoint();
                                if (pause)
                                    await pause;
                            }
                            const block = loadedBlock({ x, y, z });
                            if (!block)
                                unknown++;
                            else if (block.typeId === want)
                                matches.push({ x, y, z });
                        }
                    }
                }
                return ok(task.id, {
                    matches,
                    count: matches.length,
                    unknown,
                    complete: unknown === 0,
                });
            }
            case "view":
                return await castView(task);
            case "heightmap": {
                const cols = surfaceLocations(task);
                if (cols.length === 0)
                    return fail(task.id, "heightmap requires columns");
                const yMax = task.yMax ?? 320;
                const columns = [];
                for (const { x, z } of cols) {
                    const pause = workBudget.checkpoint();
                    if (pause)
                        await pause;
                    columns.push(surfaceColumn(x, z, yMax));
                }
                return ok(task.id, task.compact ? encodeSurface(columns, task.offset) : { columns });
            }
        }
    }
    catch (e) {
        return fail(task.id, String(e));
    }
}
export async function handleBlockWriteOp(task) {
    try {
        const mode = task.mode ?? "replace";
        if (!["replace", "keep", "destroy", "hollow", "outline"].includes(mode) ||
            (task.op === "set" && (mode === "hollow" || mode === "outline")))
            return fail(task.id, "Unsupported block placement mode");
        const first = task.op === "set" ? task.location : task.from;
        const last = task.op === "set" ? task.location : task.to;
        if (!first || !last)
            return fail(task.id, "Block write coordinates required");
        if (![first.x, first.y, first.z, last.x, last.y, last.z].every(Number.isSafeInteger) ||
            Math.min(first.y, last.y) < -64 ||
            Math.max(first.y, last.y) > 319)
            return fail(task.id, "Block coordinates must be integers with Y -64..319");
        const lo = {
            x: Math.min(first.x, last.x),
            y: Math.min(first.y, last.y),
            z: Math.min(first.z, last.z),
        };
        const hi = {
            x: Math.max(first.x, last.x),
            y: Math.max(first.y, last.y),
            z: Math.max(first.z, last.z),
        };
        if ((hi.x - lo.x + 1) * (hi.y - lo.y + 1) * (hi.z - lo.z + 1) > 32768)
            return fail(task.id, "Block fill exceeds 32768 cells");
        const permutation = resolveBlockPermutation(task.blockId, task.blockStates);
        const dimension = getOverworld();
        // Destruction must go through the engine command to preserve drops,
        // containers, block-breaking events and game-rule behavior. Serialize the
        // resolved permutation, so no user-provided command fragments are used.
        if (mode === "destroy") {
            const states = Object.entries(permutation.getAllStates())
                .map(([name, value]) => `${JSON.stringify(name)}=${JSON.stringify(value)}`)
                .join(",");
            const prefix = task.op === "set"
                ? `setblock ${lo.x} ${lo.y} ${lo.z}`
                : `fill ${lo.x} ${lo.y} ${lo.z} ${hi.x} ${hi.y} ${hi.z}`;
            // Bedrock can report successCount=0 after successfully destroying a
            // whole fill (notably when replacing with air). It is command-status
            // metadata, not an authoritative changed-block receipt. Retain the
            // candidate cells and verify their actual permutations instead.
            const candidates = [];
            let inspected = 0;
            for (let x = lo.x; x <= hi.x; x++)
                for (let y = lo.y; y <= hi.y; y++)
                    for (let z = lo.z; z <= hi.z; z++) {
                        if (inspected++ % 256 === 0) {
                            const pause = workBudget.checkpoint();
                            if (pause)
                                await pause;
                        }
                        const location = { x, y, z };
                        const current = dimension.getBlock(location);
                        if (!current)
                            return fail(task.id, "Destroy region is not loaded");
                        // Air-to-air is a no-op. Replacing a solid block with its own
                        // type still destroys/recreates it and must count its drops.
                        if (permutation.type.id !== "minecraft:air" || !current.isAir)
                            candidates.push(location);
                    }
            if (candidates.length === 0)
                return ok(task.id, { placed: 0 });
            dimension.runCommand(`${prefix} ${permutation.type.id} [${states}] destroy`);
            const expectedStates = permutation.getAllStates();
            let placed = 0;
            for (const [index, location] of candidates.entries()) {
                if (index % 256 === 0) {
                    const pause = workBudget.checkpoint();
                    if (pause)
                        await pause;
                }
                if (dimension
                    .getBlock(location)
                    ?.permutation.matches(permutation.type.id, expectedStates))
                    placed++;
            }
            return ok(task.id, { placed });
        }
        if (task.op === "set") {
            const existing = dimension.getBlock(lo);
            if (!existing)
                return fail(task.id, "Block is not loaded");
            if (mode === "keep" && !existing.isAir)
                return ok(task.id, { placed: 0 });
            dimension.setBlockPermutation(lo, permutation);
            return ok(task.id, { placed: 1 });
        }
        if (task.op !== "fill")
            return fail(task.id, `Unknown blockWriteOp: ${String(task.op)}`);
        let placed = 0;
        const fill = async (from, to, value = permutation) => {
            const result = dimension.fillBlocks(new BlockVolume(from, to), value, {
                ignoreChunkBoundErrors: true,
                ...(mode === "keep"
                    ? { blockFilter: { includeTypes: ["minecraft:air"] } }
                    : {}),
            });
            // Capacity counts the whole bounding box; iterate actual placements.
            for (const _ of result.getBlockLocationIterator()) {
                if (placed % 256 === 0) {
                    const pause = workBudget.checkpoint();
                    if (pause)
                        await pause;
                }
                placed++;
            }
        };
        const hasInterior = hi.x - lo.x >= 2 && hi.y - lo.y >= 2 && hi.z - lo.z >= 2;
        if ((mode === "outline" || mode === "hollow") && hasInterior) {
            // Six disjoint faces avoid duplicate counts. Interior stays untouched
            // for outline and is explicitly cleared for hollow.
            await fill(lo, { ...hi, y: lo.y });
            await fill({ ...lo, y: hi.y }, hi);
            await fill({ ...lo, y: lo.y + 1 }, { ...hi, x: lo.x, y: hi.y - 1 });
            await fill({ ...lo, x: hi.x, y: lo.y + 1 }, { ...hi, y: hi.y - 1 });
            await fill({ x: lo.x + 1, y: lo.y + 1, z: lo.z }, { x: hi.x - 1, y: hi.y - 1, z: lo.z });
            await fill({ x: lo.x + 1, y: lo.y + 1, z: hi.z }, { x: hi.x - 1, y: hi.y - 1, z: hi.z });
            if (mode === "hollow")
                await fill({ x: lo.x + 1, y: lo.y + 1, z: lo.z + 1 }, { x: hi.x - 1, y: hi.y - 1, z: hi.z - 1 }, BlockPermutation.resolve("minecraft:air"));
        }
        else {
            await fill(lo, hi);
        }
        return ok(task.id, { placed });
    }
    catch (e) {
        return fail(task.id, String(e));
    }
}
export async function handleBlockWriteBatch(task) {
    if (!validWriteBatch(task.operations, task.smallWrites === true))
        return fail(task.id, "Invalid block write batch size or volume");
    if (task.requireLoaded) {
        // Probe the actual batch bounds, including vertical sections, before
        // issuing any mutation. Only this explicit refusal permits a lease retry.
        const dim = getOverworld();
        const points = task.operations.flatMap((op) => [op.from, op.to]);
        const axis = (key) => points.map((p) => p[key]);
        const ready = await probeLoadedRegion({
            x: Math.min(...axis("x")),
            y: Math.min(...axis("y")),
            z: Math.min(...axis("z")),
        }, {
            x: Math.max(...axis("x")),
            y: Math.max(...axis("y")),
            z: Math.max(...axis("z")),
        }, (location) => dim.getBlock(location)?.isValid === true, () => workBudget.checkpoint());
        if (!ready.loaded)
            return ok(task.id, { notStarted: "REGION_NOT_LOADED" });
    }
    const receipts = [];
    for (const operation of task.operations) {
        const pause = workBudget.checkpoint();
        if (pause)
            await pause;
        const { from, to, blockId, states } = operation;
        const single = from.x === to.x && from.y === to.y && from.z === to.z;
        const result = await handleBlockWriteOp({
            type: "blockWriteOp",
            id: task.id,
            blockId,
            op: single ? "set" : "fill",
            ...(single ? { location: from } : { from, to }),
            ...(states ? { blockStates: states } : {}),
        });
        const benign = /0 blocks? filled/i.test(result.statusMessage);
        const data = result.data;
        const success = result.statusCode >= 0 || benign;
        receipts.push(success
            ? { success: true, placed: benign ? 0 : (data?.placed ?? 0) }
            : { success: false, error: result.statusMessage });
        if (!success && task.stopOnError !== false)
            break;
    }
    return ok(task.id, { receipts });
}
