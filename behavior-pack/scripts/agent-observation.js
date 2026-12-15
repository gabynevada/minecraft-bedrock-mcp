import { observeItem } from "./agent-items.js";
import { holdsShield, playerHasShield } from "./agent-perception.js";
import { system } from "@minecraft/server";
import { pointInSight, playerVisible, playerCrosshair, playerReach, } from "./entity-visual.js";
const radians = Math.PI / 180;
export function direction(yaw, pitch = 0) {
    return {
        x: -Math.sin(yaw * radians) * Math.cos(pitch * radians),
        y: -Math.sin(pitch * radians),
        z: Math.cos(yaw * radians) * Math.cos(pitch * radians),
    };
}
const wrap = (n) => ((n + 540) % 360) - 180;
/** Conservative short-step affordance; unknown, fluid and partial floors fail closed. */
export function safeMove(p, forward, strafe) {
    const d = direction(p.getRotation().y);
    // Bedrock moveRelative uses positive strafe for right (verified in BDS).
    const dx = d.x * forward + d.z * strafe, dz = d.z * forward - d.x * strafe;
    const length = Math.hypot(dx, dz);
    if (!length)
        return true;
    for (const t of [0.4, 0.8, 1.2, 1.6]) {
        const foot = {
            x: p.location.x + (dx / length) * t,
            y: p.location.y + 0.05,
            z: p.location.z + (dz / length) * t,
        };
        try {
            const ground = p.dimension.getBlock({ ...foot, y: foot.y - 1 });
            const a = p.dimension.getBlock(foot), b = p.dimension.getBlock({ ...foot, y: foot.y + 1 });
            if (!ground?.isValid ||
                !ground.isSolid ||
                ground.isLiquid ||
                /lava|magma|fire|cactus|campfire/.test(ground.typeId) ||
                !a?.isAir ||
                !b?.isAir)
                return false;
        }
        catch {
            return false;
        }
    }
    return true;
}
export function checkGuard(p, self, guard) {
    if (guard.item) {
        const item = p
            .getComponent("minecraft:inventory")
            ?.container?.getItem(guard.item.slot);
        if (!item ||
            observeItem(item, guard.item.slot).fingerprint !== guard.item.fingerprint)
            throw new Error("INVENTORY_CHANGED");
    }
    const age = system.currentTick - guard.tick;
    if (guard.generation !== self.generation)
        throw new Error("WORLD_RESTARTED");
    if (guard.agent_id !== self.agent_id ||
        !Number.isInteger(guard.tick) ||
        !Number.isInteger(guard.max_age_ticks) ||
        guard.max_age_ticks < 1 ||
        guard.max_age_ticks > 40 ||
        age < 0 ||
        age > guard.max_age_ticks)
        throw new Error("STALE_OBSERVATION");
    if ((guard.blocks?.length ?? 0) > 4)
        throw new Error("INVALID_GUARD");
    for (const expected of guard.blocks ?? []) {
        const eye = p.getHeadLocation();
        const center = {
            x: expected.position.x + 0.5,
            y: expected.position.y + 0.5,
            z: expected.position.z + 0.5,
        };
        const delta = {
            x: center.x - eye.x,
            y: center.y - eye.y,
            z: center.z - eye.z,
        };
        const distance = Math.hypot(delta.x, delta.y, delta.z);
        // Preconditions must not become an oracle for remote or hidden blocks.
        if (!Object.values(expected.position).every(Number.isInteger) ||
            distance > 6)
            throw new Error("GUARD_TARGET_OUT_OF_REACH");
        if (distance > 0.01) {
            const hit = p.dimension.getBlockFromRay(eye, { x: delta.x / distance, y: delta.y / distance, z: delta.z / distance }, {
                maxDistance: distance,
                includePassableBlocks: true,
                includeLiquidBlocks: true,
            });
            if (hit &&
                (hit.block.location.x !== expected.position.x ||
                    hit.block.location.y !== expected.position.y ||
                    hit.block.location.z !== expected.position.z))
                throw new Error("GUARD_TARGET_NOT_VISIBLE");
        }
        const block = p.dimension.getBlock(expected.position);
        if (!block?.isValid || block.typeId !== expected.block)
            throw new Error("PRECONDITION_CHANGED");
        const states = block.permutation.getAllStates();
        if (expected.states &&
            Object.entries(expected.states).some(([k, v]) => states[k] !== v))
            throw new Error("PRECONDITION_CHANGED");
    }
}
export function viewAxes(yaw, pitch) {
    const forward = direction(yaw, pitch), right = direction(yaw + 90);
    const up = {
        x: right.y * forward.z - right.z * forward.y,
        y: right.z * forward.x - right.x * forward.z,
        z: right.x * forward.y - right.y * forward.x,
    };
    return { forward, right, up };
}
export function observeAgent(p, self, profile = "full", firstPerson = false) {
    if (p.dimension.id !== "minecraft:overworld")
        throw new Error("OBSERVE_DIMENSION_UNSUPPORTED");
    const eye = p.getHeadLocation(), rotation = p.getRotation();
    const { forward, right, up } = viewAxes(rotation.y, rotation.x);
    const blocks = new Map();
    let crosshair;
    let rays = 0;
    const hit = (d, middle, peripheral = false) => {
        rays++;
        const length = Math.hypot(d.x, d.y, d.z);
        const aim = { x: d.x / length, y: d.y / length, z: d.z / length };
        const ray = p.dimension.getBlockFromRay(eye, aim, {
            // Bedrock counts voxel crossings. Bound the actual peripheral hit below.
            maxDistance: peripheral ? 8 : 16,
            includePassableBlocks: true,
            includeLiquidBlocks: true,
        });
        if (!ray)
            return;
        const b = ray.block, pos = b.location;
        // Bedrock wraps the top of a full cube to local Y=0.
        const height = firstPerson && ray.face === "Up" && ray.faceLocation.y === 0
            ? 1
            : ray.faceLocation.y;
        const point = {
            x: pos.x + ray.faceLocation.x,
            y: pos.y + height,
            z: pos.z + ray.faceLocation.z,
        };
        const distance = Math.hypot(point.x - eye.x, point.y - eye.y, point.z - eye.z);
        if (peripheral && distance > 3.5)
            return;
        const value = {
            position: { ...pos },
            block: b.typeId,
            states: b.permutation.getAllStates(),
            face: ray.face,
            distance,
        };
        const key = `${pos.x},${pos.y},${pos.z}`;
        const previous = blocks.get(key);
        if (firstPerson && value.distance < 4 && b.typeId.endsWith("_door")) {
            // The center of a door's voxel can be in the path even when the
            // actual panel is beside us. Measure the face we really saw.
            if (ray.face === "East" || ray.face === "West")
                value.panel_clearance = Math.abs(point.x - eye.x);
            if (ray.face === "North" || ray.face === "South")
                value.panel_clearance = Math.abs(point.z - eye.z);
        }
        if (firstPerson &&
            ray.face === "Up" &&
            value.distance <= 4 &&
            !b.isLiquid &&
            !b.isWaterlogged &&
            height > 0 &&
            height <= 1) {
            const solid = b.isSolid;
            // Glass, slabs and stairs aren't "solid". Recheck only the same
            // visible ray, stopping at the hit. Never infer a floor behind it.
            // Carpet is a thin overlay Bedrock skips with passable blocks.
            let supported = solid || (height === 1 / 16 && b.typeId.endsWith("_carpet"));
            if (!supported &&
                !/(?:_fence|_wall|_pane|_trapdoor|_fence_gate|:iron_bars)$/.test(b.typeId)) {
                const hit = p.dimension.getBlockFromRay(eye, aim, {
                    maxDistance: value.distance + 0.01,
                    usePreciseRaycast: true,
                    includePassableBlocks: false,
                    includeLiquidBlocks: true,
                });
                const at = hit?.block.location;
                supported =
                    hit?.face === "Up" &&
                        at?.x === pos.x &&
                        at.y === pos.y &&
                        at.z === pos.z;
            }
            if (supported)
                value.support = { height, solid };
        }
        // A tread and its riser can both be sampled. Keep the closest supported
        // top for movement, independent of the exact crosshair below.
        if (!previous?.support ||
            (value.support && value.distance < previous.distance))
            blocks.set(key, value);
        if (middle)
            crosshair = { ...value, ...pos };
    };
    if (profile === "full")
        for (let row = -2; row <= 2; row++)
            for (let col = -4; col <= 4; col++) {
                const x = (col / 4) * Math.tan(40 * radians), y = (row / 2) * Math.tan(25 * radians);
                hit({
                    x: forward.x + right.x * x + up.x * y,
                    y: forward.y + right.y * x + up.y * y,
                    z: forward.z + right.z * x + up.z * y,
                }, row === 0 && col === 0);
            }
    // A narrow lower periphery for the next walking step. Only first hits
    // from the eyes, never a vertical probe from above the destination.
    if (firstPerson &&
        profile === "full" &&
        p.isOnGround &&
        rotation.x >= -2 &&
        rotation.x < 30) {
        const ahead = direction(rotation.y);
        const down = p.location.y - eye.y;
        for (const distance of [0.875, 1.25, 1.625])
            for (const side of [-0.25, 0, 0.25])
                hit({
                    x: ahead.x * distance + right.x * side,
                    y: down,
                    z: ahead.z * distance + right.z * side,
                }, false, true);
    }
    const visible = [];
    const scanEntities = profile !== "escort" && profile !== "personal";
    const scanMovement = scanEntities && !firstPerson;
    if (scanEntities)
        for (const e of p.dimension.getEntities({
            location: eye,
            maxDistance: 32,
            closest: 64,
        })) {
            if (e.id === p.id || (firstPerson && !playerVisible(e)))
                continue;
            const sighted = visiblePoint(e);
            if (!sighted)
                continue;
            const delta = {
                x: e.location.x - eye.x,
                y: e.location.y - eye.y,
                z: e.location.z - eye.z,
            };
            const details = {};
            if (firstPerson) {
                details.pitch =
                    -Math.atan2(sighted.y - eye.y, Math.hypot(sighted.x - eye.x, sighted.z - eye.z)) /
                        radians -
                        rotation.x;
            }
            try {
                const health = e.getComponent("minecraft:health");
                if (health && Number.isFinite(health.currentValue))
                    details.health = health.currentValue;
                if (health && Number.isFinite(health.effectiveMax))
                    details.max_health = health.effectiveMax;
            }
            catch {
                /* Unsupported readback is unknown, not zero health. */
            }
            for (const [key, read] of [
                ["velocity", () => e.getVelocity()],
                ["facing", () => e.getViewDirection()],
            ]) {
                try {
                    const point = read();
                    if ([point.x, point.y, point.z].every(Number.isFinite))
                        details[key] = { ...point };
                }
                catch {
                    /* Do not infer motion or intent when readback is unavailable. */
                }
            }
            visible.push({
                ...details,
                entity_id: e.id,
                type: e.typeId.replace(/^minecraft:/, ""),
                ...(e.nameTag ? { name: e.nameTag } : {}),
                position: { ...e.location },
                distance: Math.hypot(delta.x, delta.y, delta.z),
                bearing: wrap(Math.atan2(-delta.x, delta.z) / radians - rotation.y),
            });
            if (visible.length === 32)
                break;
        }
    function visiblePoint(e) {
        try {
            const b = e.getAABB();
            // Same point must be within the view and unoccluded; avoid hidden entity leaks.
            const points = firstPerson && e.typeId !== "minecraft:player"
                ? [b.center, e.getHeadLocation()]
                : [e.getHeadLocation(), b.center];
            for (const x of [-0.8, 0.8])
                for (const y of [-0.8, 0.8])
                    for (const z of [-0.8, 0.8])
                        points.push({
                            x: b.center.x + x * b.extent.x,
                            y: b.center.y + y * b.extent.y,
                            z: b.center.z + z * b.extent.z,
                        });
            return points.find((pt) => {
                const delta = { x: pt.x - eye.x, y: pt.y - eye.y, z: pt.z - eye.z };
                const depth = delta.x * forward.x + delta.y * forward.y + delta.z * forward.z;
                const horizontal = delta.x * right.x + delta.y * right.y + delta.z * right.z;
                const vertical = delta.x * up.x + delta.y * up.y + delta.z * up.z;
                if (depth <= 0 ||
                    Math.abs(horizontal) > depth * Math.tan(40 * radians) ||
                    Math.abs(vertical) > depth * Math.tan(25 * radians))
                    return false;
                return pointInSight(e.dimension, eye, pt);
            });
        }
        catch {
            return undefined;
        }
    }
    const inventory = profile === "escort"
        ? undefined
        : p.getComponent("minecraft:inventory")?.container;
    const slots = [];
    for (let slot = 0; slot < (inventory?.size ?? 0); slot++) {
        const item = inventory.getItem(slot);
        if (item)
            slots.push(observeItem(item, slot));
    }
    const aimed = firstPerson && scanEntities ? playerCrosshair(p, 32) : undefined;
    const hunger = p.getComponent("minecraft:player.hunger")?.currentValue;
    return {
        generation: self.generation,
        tick: system.currentTick,
        captured_at: Date.now(),
        self,
        camera: {
            eye,
            yaw: rotation.y,
            pitch: rotation.x,
            fov: 80,
            maxDistance: 16,
        },
        ...(crosshair ? { crosshair } : {}),
        ...(aimed && visible.some((e) => e.entity_id === aimed.entity.id)
            ? {
                crosshair_entity: {
                    type: aimed.entity.typeId.replace(/^minecraft:/, ""),
                    distance: aimed.distance,
                    in_reach: aimed.distance <= playerReach,
                },
            }
            : {}),
        blocks: [...blocks.values()],
        visible,
        inventory: {
            selected_slot: p.selectedSlotIndex,
            slots,
            ...(profile !== "escort"
                ? { shield_equipped: firstPerson ? playerHasShield(p) : holdsShield(p) }
                : {}),
        },
        ...(hunger !== undefined ? { hunger } : {}),
        on_ground: p.isOnGround,
        effects: p.getEffects().map((e) => ({
            id: e.typeId,
            amplifier: e.amplifier,
            duration: e.duration,
        })),
        movement: {
            // Unsampled affordances fail closed; sampling.omitted distinguishes
            // unknown from an observed obstruction.
            forward: scanMovement && safeMove(p, 1, 0),
            backward: scanMovement && safeMove(p, -1, 0),
            left: scanMovement && safeMove(p, 0, -1),
            right: scanMovement && safeMove(p, 0, 1),
        },
        sampling: {
            rays,
            entity_limit: scanEntities ? 32 : 0,
            complete: false,
            profile,
            omitted: [
                ...(profile !== "full" ? ["blocks"] : []),
                ...(!scanEntities ? ["visible"] : []),
                ...(profile === "escort" ? ["inventory"] : []),
                ...(!scanMovement ? ["movement"] : []),
            ],
        },
    };
}
