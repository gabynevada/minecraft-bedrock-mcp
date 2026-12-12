const normal = {
    Up: [0, 1, 0],
    Down: [0, -1, 0],
    North: [0, 0, -1],
    South: [0, 0, 1],
    East: [1, 0, 0],
    West: [-1, 0, 0],
};
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const center = (p) => ({ x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 });
const offsets = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
    [2, 0],
    [-2, 0],
    [0, 2],
    [0, -2],
];
export function candidates(cell, feet) {
    const t = cell.position, [nx, , nz] = normal[cell.face ?? "Up"];
    return offsets
        .filter(([x, z]) => x * nx + z * nz >= 0)
        .map(([x, z]) => ({
        x: t.x + x + 0.5,
        y: Math.floor(feet.y),
        z: t.z + z + 0.5,
    }))
        .sort((a, b) => distance(a, feet) - distance(b, feet));
}
/** Observe only a cell the player can see and reach. Undefined means reposition. */
function inspect(p, t) {
    const eye = p.getHeadLocation(), c = center(t), d = distance(eye, c);
    if (d > 4.5)
        return;
    if (d > 0.01) {
        const hit = p.dimension.getBlockFromRay(eye, { x: (c.x - eye.x) / d, y: (c.y - eye.y) / d, z: (c.z - eye.z) / d }, { includeLiquidBlocks: true, includePassableBlocks: true, maxDistance: d });
        if (hit && distance(hit.block.location, t) > 0)
            return;
    }
    const b = p.dimension.getBlock(t);
    return b?.isValid ? b.typeId : undefined;
}
function standingPoint(p, q, cell) {
    const t = cell.position;
    for (const dy of [0, 1, -1]) {
        const feet = { ...q, y: q.y + dy };
        const eye = { ...feet, y: feet.y + 1.52 };
        if (distance(eye, center(t)) > 4.4)
            continue;
        if ((cell.face ?? "Up") === "Up" && eye.y <= t.y)
            continue;
        if (cell.face === "Down" && eye.y >= t.y + 1)
            continue;
        try {
            const base = p.dimension.getBlock({ ...feet, y: feet.y - 1 });
            const body = p.dimension.getBlock(feet);
            if (!base?.isSolid ||
                base.isLiquid ||
                /magma|cactus|campfire|fire|lava|powder_snow/.test(base.typeId))
                continue;
            if (!body?.isAir && !body?.typeId.endsWith("_carpet"))
                continue;
            if (p.dimension.getBlock({ ...feet, y: feet.y + 1 })?.isAir)
                return feet;
        }
        catch {
            /* unloaded or out of height bounds */
        }
    }
    return;
}
function material(p, id) {
    const c = p.getComponent("minecraft:inventory")?.container;
    if (!c)
        throw new Error("INVENTORY_UNAVAILABLE");
    let empty = -1;
    for (let i = 0; i < c.size; i++) {
        const item = c.getItem(i);
        if (!item && i < 9 && empty < 0)
            empty = i;
        if (item?.typeId === id)
            return {
                slot: i,
                hotbar: i < 9 ? i : empty >= 0 ? empty : (p.selectedSlotIndex + 1) % 9,
            };
    }
    return;
}
const retryable = /^(FACE_NOT_VISIBLE|PLACE_REJECTED|NO_BLOCK_CHANGE|OCCLUDED|OUT_OF_REACH|STUCK|REPLAN_LIMIT|PARTIAL_PATH|TIMEOUT)(:|$)/;
/** One bounded, interruptible physical placement. Poll never waits for native movement. */
export function buildCell(cell, host) {
    const block = cell.block.includes(":")
        ? cell.block
        : "minecraft:" + cell.block;
    const t = cell.position, face = cell.face ?? "Up";
    const [dx, dy, dz] = normal[face];
    const support = { x: t.x - dx, y: t.y - dy, z: t.z - dz };
    const metrics = {
        placed: 0,
        matched: 0,
        attempts: 0,
        retries: 0,
        moves: 0,
        distance: 0,
        swaps: 0,
        ticks: 0,
    };
    const started = host.tick();
    const tried = new Set();
    let action, previous;
    let retryAt = 0;
    let move = false, lastFailure;
    function result(success, message) {
        metrics.ticks = host.tick() - started;
        metrics.distance = Math.round(metrics.distance * 100) / 100;
        return {
            success,
            message,
            build: metrics,
            data: { position: t, block, ...(lastFailure ? { lastFailure } : {}) },
        };
    }
    function cancel() {
        if (action && (action.state === "running" || action.state === "queued"))
            host.cancel(action.action_id);
    }
    return {
        cancel() {
            cancel();
            return result(false, "CANCELLED");
        },
        poll() {
            try {
                const p = host.player(), feet = p.location;
                if (previous)
                    metrics.distance += distance(previous, feet);
                previous = { ...feet };
                if (host.tick() - started > 600) {
                    cancel();
                    return result(false, "BUILD_TIMEOUT");
                }
                if (host.tick() < retryAt)
                    return;
                if (action?.state === "running" || action?.state === "queued")
                    return;
                const finished = action;
                action = undefined;
                const observed = inspect(p, t);
                if (observed === block) {
                    if (finished?.action === "place")
                        metrics.placed++;
                    else
                        metrics.matched++;
                    return result(true, metrics.placed ? "PLACED" : "ALREADY_PRESENT");
                }
                if (observed && observed !== "minecraft:air")
                    return result(false, "TARGET_OCCUPIED");
                if (finished) {
                    const reason = finished.reason ?? finished.state;
                    if (finished.action === "place" &&
                        (finished.state === "completed" ||
                            reason === "TIMEOUT" ||
                            !observed))
                        return result(false, "PLACEMENT_UNCONFIRMED");
                    if (finished.state !== "completed") {
                        if (!retryable.test(reason))
                            return result(false, reason);
                        // A busy use-item cooldown clears without walking. Retry once
                        // from the same spot after verifying the target is still empty.
                        if (reason === "PLACE_REJECTED" && lastFailure !== reason) {
                            lastFailure = reason;
                            retryAt = host.tick() + 7;
                            return;
                        }
                        lastFailure = reason;
                        move = true;
                    }
                }
                if (metrics.attempts >= 5)
                    return result(false, lastFailure ?? "ATTEMPT_LIMIT");
                if (!observed ||
                    distance(p.getHeadLocation(), center(support)) > 4.45 ||
                    move ||
                    Math.hypot(feet.x - t.x - 0.5, feet.z - t.z - 0.5) < 0.85) {
                    if (metrics.moves >= 6)
                        return result(false, lastFailure ?? "NO_STANCE");
                    for (const q of candidates(cell, feet)) {
                        const key = q.x + "," + q.z;
                        if (tried.has(key) || distance(q, feet) < 0.75)
                            continue;
                        tried.add(key);
                        const dest = standingPoint(p, q, cell);
                        if (!dest)
                            continue;
                        metrics.moves++;
                        move = false;
                        action = host.run({
                            action: "navigate",
                            position: dest,
                            tolerance: 0.35,
                            timeout_ms: 6000,
                        });
                        return;
                    }
                    return result(false, lastFailure ?? "NO_STANCE");
                }
                const item = material(p, block);
                if (!item)
                    return result(false, "MISSING_MATERIAL");
                if (item.slot > 8) {
                    metrics.swaps++;
                    action = host.run({
                        action: "equip",
                        slot: item.slot,
                        hotbar_slot: item.hotbar,
                    });
                    return;
                }
                if (metrics.attempts > 0)
                    metrics.retries++;
                metrics.attempts++;
                action = host.run({
                    action: "place",
                    position: support,
                    face,
                    slot: item.hotbar,
                });
                return;
            }
            catch (e) {
                cancel();
                return result(false, e instanceof Error ? e.message : String(e));
            }
        },
    };
}
