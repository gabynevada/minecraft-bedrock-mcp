import { world, system, GameMode, Direction, } from "@minecraft/server";
import { spawnSimulatedPlayer, } from "@minecraft/server-gametest";
export const agentGeneration = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const agents = new Map();
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const center = (p) => ({
    x: p.x + 0.5,
    y: p.y + 0.5,
    z: p.z + 0.5,
});
const sameBlock = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z;
const error = (reason) => {
    throw new Error(reason);
};
function stopNative(p) {
    if (!p?.isValid)
        return;
    for (const stop of [
        () => p.stopMoving(),
        () => p.stopBreakingBlock(),
        () => p.stopInteracting(),
        () => p.stopUsingItem(),
    ]) {
        try {
            stop();
        }
        catch {
            /* dead player */
        }
    }
}
function finish(m, state, reason = null) {
    if (!m.current)
        return;
    const r = m.current.result;
    r.state = state;
    r.reason = reason;
    r.elapsed_ticks = system.currentTick - m.current.start;
    if (m.player?.isValid)
        r.evidence["final_position"] = { ...m.player.location };
    stopNative(m.player);
    m.last = r;
    m.current = undefined;
}
function snapshot(m, action, fresh = false) {
    const p = m.player;
    if (!p?.isValid)
        return {
            identity: m.identity,
            generation: agentGeneration,
            lifecycle: "absent",
            player_name: null,
            display_name: null,
            entity_id: null,
            action: action ?? m.last ?? null,
        };
    const health = p.getComponent("minecraft:health")?.currentValue ?? 0;
    return {
        identity: m.identity,
        generation: agentGeneration,
        lifecycle: health > 0 ? "alive" : "dead",
        player_name: p.name,
        display_name: p.nameTag || p.name,
        entity_id: p.id,
        position: { ...p.location },
        head_position: p.getHeadLocation(),
        rotation: p.getRotation(),
        dimension: p.dimension.id,
        health,
        selected_slot: p.selectedSlotIndex,
        action: action ?? m.current?.result ?? m.last ?? null,
        fresh_spawn: fresh,
    };
}
function player(m, allowDead = false) {
    if (!m.player?.isValid)
        return error("NOT_JOINED");
    if (!allowDead &&
        (m.player.getComponent("minecraft:health")?.currentValue ?? 0) <= 0)
        return error("DEAD");
    return m.player;
}
function targetEntity(p, id) {
    const e = world.getEntity(id);
    if (!e?.isValid)
        return error("TARGET_MISSING");
    if (e.dimension.id !== p.dimension.id)
        return error("WRONG_DIMENSION");
    return e;
}
function visible(p, pos, block, reach = 4.5) {
    const eye = p.getHeadLocation(), d = distance(eye, pos);
    if (d > reach)
        error("OUT_OF_REACH");
    if (d < 0.001)
        return;
    const dir = {
        x: (pos.x - eye.x) / d,
        y: (pos.y - eye.y) / d,
        z: (pos.z - eye.z) / d,
    };
    const hit = p.dimension.getBlockFromRay(eye, dir, {
        maxDistance: d + 0.01,
        includePassableBlocks: false,
        includeLiquidBlocks: false,
    });
    if (hit && (!block || !sameBlock(hit.block.location, block)))
        error("OCCLUDED");
}
function blockAt(p, pos) {
    const b = p.dimension.getBlock(pos);
    if (!b)
        return error("UNLOADED_TARGET");
    return b;
}
function blockState(p, pos) {
    const b = blockAt(p, pos);
    return JSON.stringify({
        type: b.typeId,
        states: b.permutation.getAllStates(),
    });
}
function validateName(name, self) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name))
        error("INVALID_NAME");
    const key = name.toLowerCase();
    if (world
        .getAllPlayers()
        .some((p) => p.id !== self?.id &&
        (p.name.toLowerCase() === key || p.nameTag.toLowerCase() === key)))
        error("NAME_IN_USE");
}
function rename(m, name, result) {
    const p = player(m, true);
    validateName(name, p);
    result.evidence["previous_display_name"] = p.nameTag || p.name;
    p.nameTag = name;
    if (p.nameTag !== name)
        error("RENAME_REJECTED");
    m.profile.name = name;
    result.evidence["display_name"] = p.nameTag;
    result.evidence["player_name"] = p.name;
}
function start(m, input) {
    const id = input.request_id;
    if (!id)
        return error("REQUEST_ID_REQUIRED");
    const { wait_ms: _wait, ...payload } = input;
    const signature = JSON.stringify(payload);
    const old = m.history.get(id);
    if (old) {
        if (old.signature !== signature)
            error("REQUEST_ID_CONFLICT");
        return old.result;
    }
    if (m.seen.has(id))
        return error("ACTION_EXPIRED");
    const remember = m.seen.size < 4096;
    if (!remember && !["stop", "leave"].includes(input.action))
        return error("ACTION_HISTORY_FULL");
    if (m.current && !["stop", "leave"].includes(input.action))
        return error("BUSY");
    if (input.action === "stop" || input.action === "leave")
        finish(m, "cancelled", "STOPPED");
    const result = {
        action_id: id,
        action: input.action,
        state: "running",
        reason: null,
        elapsed_ticks: 0,
        evidence: {},
    };
    m.history.set(id, { signature, result });
    if (remember)
        m.seen.add(id);
    if (m.history.size > 128)
        m.history.delete(m.history.keys().next().value);
    const now = system.currentTick;
    m.current = {
        result,
        start: now,
        end: now + Math.ceil((input.timeout_ms ?? 10000) / 50),
        check: () => true,
        lastPosition: { x: 0, y: 0, z: 0 },
        progressTick: now,
    };
    try {
        if (input.action === "join") {
            let fresh = false;
            if (!m.player?.isValid) {
                const name = input.name ?? m.profile.name;
                validateName(name);
                const dim = world.getDimension(m.profile.dimension);
                const feet = {
                    x: Math.floor(m.profile.spawn.x),
                    y: Math.floor(m.profile.spawn.y),
                    z: Math.floor(m.profile.spawn.z),
                };
                const floor = dim.getBlock({ ...feet, y: feet.y - 1 });
                if (!floor ||
                    floor.isAir ||
                    floor.isLiquid ||
                    !dim.getBlock(feet)?.isAir ||
                    !dim.getBlock({ ...feet, y: feet.y + 1 })?.isAir)
                    error("UNSAFE_SPAWN");
                m.player = spawnSimulatedPlayer({ ...m.profile.spawn, dimension: dim }, name, {
                    survival: GameMode.Survival,
                    creative: GameMode.Creative,
                    adventure: GameMode.Adventure,
                }[m.profile.gamemode]);
                m.profile.name = name;
                fresh = true;
            }
            if (input.name !== undefined)
                rename(m, input.name, result);
            result.evidence["fresh_spawn"] = fresh;
            finish(m, "completed");
            return result;
        }
        if (input.action === "rename") {
            if (input.name === undefined)
                error("INVALID_NAME");
            rename(m, input.name, result);
            finish(m, "completed");
            return result;
        }
        if (input.action === "leave") {
            stopNative(m.player);
            if (m.player?.isValid)
                m.player.disconnect();
            m.player = undefined;
            finish(m, "completed");
            return result;
        }
        if (input.action === "stop") {
            stopNative(m.player);
            finish(m, "completed");
            return result;
        }
        const p = player(m, input.action === "respawn");
        const run = m.current;
        run.lastPosition = { ...p.location };
        result.evidence["initial_position"] = { ...p.location };
        const inventory = () => p.getComponent("minecraft:inventory")?.container ??
            error("INVENTORY_UNAVAILABLE");
        const aim = () => {
            if (input.position)
                p.lookAtLocation(center(input.position));
            else if (input.entity_id)
                p.lookAtEntity(targetEntity(p, input.entity_id));
        };
        switch (input.action) {
            case "navigate": {
                const pos = input.position;
                if (distance(p.location, pos) > 128)
                    error("TARGET_TOO_FAR");
                blockAt(p, pos);
                const nav = p.navigateToLocation(pos, input.speed ?? 1);
                result.evidence["full_path"] = nav.isFullPath;
                let approaching = false;
                run.check = () => {
                    const remaining = distance(p.location, pos);
                    result.evidence["remaining_distance"] = remaining;
                    if (remaining <= (input.tolerance ?? 0.5))
                        return true;
                    if (!approaching && nav.isFullPath && remaining < 1.25) {
                        p.moveToLocation(pos, { speed: input.speed ?? 1 });
                        approaching = true;
                    }
                    if (distance(p.location, run.lastPosition) > 0.05) {
                        run.lastPosition = { ...p.location };
                        run.progressTick = system.currentTick;
                    }
                    if (system.currentTick - run.progressTick > 40)
                        error(nav.isFullPath ? "STUCK" : "PARTIAL_PATH");
                    return false;
                };
                break;
            }
            case "move":
                p.moveRelative(input.strafe, input.forward, input.speed ?? 1);
                run.check = () => system.currentTick - now >= Math.ceil(input.duration_ms / 50);
                break;
            case "turn":
                if (input.position)
                    p.lookAtLocation(input.position);
                else if (input.entity_id)
                    p.lookAtEntity(targetEntity(p, input.entity_id));
                else
                    p.setRotation({ x: input.pitch ?? 0, y: input.yaw });
                run.check = () => {
                    result.evidence["rotation"] = p.getRotation();
                    return system.currentTick - now >= 10;
                };
                break;
            case "jump": {
                if (!p.jump())
                    error("JUMP_REJECTED");
                const y = p.location.y;
                let rose = false;
                run.check = () => {
                    rose || (rose = p.location.y > y + 0.1);
                    result.evidence["rose"] = rose;
                    return rose && p.isOnGround;
                };
                break;
            }
            case "equip": {
                const c = inventory(), source = input.slot, dest = input.hotbar_slot ?? source;
                if (dest > 8)
                    error("HOTBAR_SLOT_REQUIRED");
                if (!c.getItem(source))
                    error("NO_ITEM");
                if (source !== dest)
                    c.swapItems(source, dest, c);
                p.selectedSlotIndex = dest;
                result.evidence["selected_slot"] = p.selectedSlotIndex;
                result.evidence["item"] = c.getItem(dest)?.typeId;
                finish(m, "completed");
                break;
            }
            case "mine": {
                const pos = input.position;
                visible(p, center(pos), pos);
                const before = blockState(p, pos);
                if (blockAt(p, pos).isAir)
                    error("NO_BLOCK");
                aim();
                if (!p.breakBlock(pos))
                    error("MINE_REJECTED");
                run.check = () => {
                    visible(p, center(pos), pos);
                    const after = blockState(p, pos);
                    result.evidence["before"] = before;
                    result.evidence["after"] = after;
                    const remaining = blockAt(p, pos);
                    return remaining.isAir || remaining.isLiquid;
                };
                break;
            }
            case "place": {
                const pos = input.position, face = input.face;
                visible(p, center(pos), pos);
                const offsets = {
                    Up: { x: 0, y: 1, z: 0 },
                    Down: { x: 0, y: -1, z: 0 },
                    East: { x: 1, y: 0, z: 0 },
                    West: { x: -1, y: 0, z: 0 },
                    North: { x: 0, y: 0, z: -1 },
                    South: { x: 0, y: 0, z: 1 },
                };
                const off = offsets[face];
                const facePoint = {
                    x: pos.x + 0.5 + off.x * 0.499,
                    y: pos.y + 0.5 + off.y * 0.499,
                    z: pos.z + 0.5 + off.z * 0.499,
                };
                const eye = p.getHeadLocation(), length = distance(eye, facePoint);
                const faceHit = p.dimension.getBlockFromRay(eye, {
                    x: (facePoint.x - eye.x) / length,
                    y: (facePoint.y - eye.y) / length,
                    z: (facePoint.z - eye.z) / length,
                }, {
                    // Reach was checked above; extend beyond the face to obtain a native hit.
                    maxDistance: 5,
                    includePassableBlocks: false,
                    includeLiquidBlocks: false,
                });
                result.evidence["support_face"] = faceHit
                    ? {
                        position: faceHit.block.location,
                        face: faceHit.face,
                        requested_face: face,
                    }
                    : null;
                if (!faceHit ||
                    !sameBlock(faceHit.block.location, pos) ||
                    faceHit.face !== Direction[face])
                    error("FACE_NOT_VISIBLE");
                const placed = { x: pos.x + off.x, y: pos.y + off.y, z: pos.z + off.z };
                const c = inventory(), slot = input.slot, item = c.getItem(slot);
                if (!item)
                    error("NO_ITEM");
                const before = blockState(p, placed), count = item.amount;
                aim();
                if (!p.useItemInSlotOnBlock(slot, pos, Direction[face]))
                    error("PLACE_REJECTED");
                run.check = () => {
                    const after = blockState(p, placed);
                    result.evidence = {
                        ...result.evidence,
                        position: placed,
                        before,
                        after,
                        inventory_before: count,
                        inventory_after: c.getItem(slot)?.amount ?? 0,
                    };
                    if (system.currentTick - now < 4)
                        return false;
                    if (before === after)
                        error("NO_BLOCK_CHANGE");
                    return true;
                };
                break;
            }
            case "interact":
            case "attack": {
                if (input.position)
                    visible(p, center(input.position), input.position);
                if (input.entity_id)
                    visible(p, targetEntity(p, input.entity_id).getHeadLocation(), undefined, input.action === "attack" ? 3 : 4.5);
                aim();
                let performed = false;
                const before = input.position
                    ? blockState(p, input.position)
                    : input.entity_id
                        ? targetEntity(p, input.entity_id).getComponent("minecraft:health")
                            ?.currentValue
                        : null;
                run.check = () => {
                    if (system.currentTick - now < 10)
                        return false;
                    if (!performed) {
                        if (input.position)
                            visible(p, center(input.position), input.position);
                        if (input.entity_id) {
                            const e = targetEntity(p, input.entity_id);
                            visible(p, e.getHeadLocation(), undefined, input.action === "attack" ? 3 : 4.5);
                            if (p.getEntitiesFromViewDirection({
                                maxDistance: input.action === "attack" ? 3 : 4.5,
                            })[0]?.entity.id !== e.id)
                                error("TARGET_NOT_AIMED");
                        }
                        if (input.position &&
                            !sameBlock(p.getBlockFromViewDirection({ maxDistance: 4.5 })?.block
                                .location ?? { x: NaN, y: NaN, z: NaN }, input.position))
                            error("TARGET_NOT_AIMED");
                        if (!input.position && !input.entity_id) {
                            const entity = p.getEntitiesFromViewDirection({
                                maxDistance: input.action === "attack" ? 3 : 4.5,
                            })[0]?.entity;
                            const block = p.getBlockFromViewDirection({
                                maxDistance: 4.5,
                            })?.block;
                            if (entity)
                                visible(p, entity.getHeadLocation(), undefined, input.action === "attack" ? 3 : 4.5);
                            else if (input.action === "attack" || !block)
                                error("NO_TARGET");
                            else
                                visible(p, center(block.location), block.location);
                        }
                        if (!(input.action === "attack" ? p.attack() : p.interact()))
                            error("ACTION_REJECTED");
                        performed = true;
                        return false;
                    }
                    result.evidence["performed"] = true;
                    result.evidence["before"] = before;
                    result.evidence["after"] = input.position
                        ? blockState(p, input.position)
                        : input.entity_id
                            ? (world
                                .getEntity(input.entity_id)
                                ?.getComponent("minecraft:health")?.currentValue ?? null)
                            : null;
                    result.evidence["verification"] =
                        "native_action_performed; inspect before/after for target effect";
                    return true;
                };
                break;
            }
            case "use":
                if (!inventory().getItem(p.selectedSlotIndex))
                    error("NO_ITEM");
                if (!p.useItemInSlot(p.selectedSlotIndex))
                    error("USE_REJECTED");
                result.evidence["verification"] =
                    "item_use_attempt; item-specific effect not asserted";
                run.check = () => system.currentTick - now >= Math.ceil(input.duration_ms / 50);
                break;
            case "respawn":
                if ((p.getComponent("minecraft:health")?.currentValue ?? 0) > 0)
                    error("NOT_DEAD");
                if (!p.respawn())
                    error("RESPAWN_REJECTED");
                run.check = () => {
                    if ((p.getComponent("minecraft:health")?.currentValue ?? 0) <= 0)
                        return false;
                    p.nameTag = m.profile.name;
                    return true;
                };
                break;
            default:
                error("UNKNOWN_ACTION");
        }
    }
    catch (e) {
        finish(m, "failed", String(e instanceof Error ? e.message : e));
    }
    return result;
}
export function handleAgent(task) {
    try {
        if (task.generation !== agentGeneration)
            error("WORLD_RESTARTED");
        if (Date.now() > task.expires)
            error("REQUEST_EXPIRED");
        if (task.profile.mode === "off")
            error("AGENT_DISABLED");
        let m = agents.get(task.identity);
        if (task.op === "lease") {
            if (!m) {
                if (agents.size >= 64)
                    error("AGENT_LIMIT");
                m = {
                    identity: task.identity,
                    owner: task.owner,
                    profile: { ...task.profile },
                    renewed: Date.now(),
                    released: null,
                    history: new Map(),
                    seen: new Set(),
                };
                agents.set(task.identity, m);
            }
            if (m.owner !== task.owner)
                finish(m, "cancelled", "OWNER_CHANGED");
            m.owner = task.owner;
            m.renewed = Date.now();
            m.released = null;
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Lease renewed",
                data: snapshot(m),
            };
        }
        if (!m || m.owner !== task.owner)
            error("LEASE_REQUIRED");
        const managed = m;
        if (task.op === "release") {
            finish(managed, "cancelled", "SESSION_CLOSED");
            stopNative(managed.player);
            managed.released = Date.now();
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Lease released",
                data: snapshot(managed),
            };
        }
        if (managed.released !== null || Date.now() - managed.renewed > 15000)
            error("LEASE_EXPIRED");
        let action;
        if (task.input.action === "status") {
            if (task.input.action_id) {
                action = managed.history.get(task.input.action_id)?.result;
                if (!action)
                    error("ACTION_EXPIRED");
            }
        }
        else
            action = start(managed, task.input);
        const data = snapshot(managed, action, action?.evidence["fresh_spawn"] === true);
        const failed = action?.state === "failed" || action?.state === "cancelled";
        return {
            id: task.id,
            statusCode: failed ? -1 : 0,
            statusMessage: failed ? (action.reason ?? action.state) : "Agent state",
            data,
        };
    }
    catch (e) {
        return {
            id: task.id,
            statusCode: -1,
            statusMessage: e instanceof Error ? e.message : String(e),
        };
    }
}
system.runInterval(() => {
    for (const [id, m] of agents) {
        const now = Date.now();
        if (m.released === null && now - m.renewed > 15000) {
            finish(m, "cancelled", "LEASE_EXPIRED");
            stopNative(m.player);
            m.released = now;
        }
        if (m.released !== null && now - m.released > 60000) {
            stopNative(m.player);
            try {
                if (m.player?.isValid)
                    m.player.disconnect();
            }
            catch {
                /* already left */
            }
            agents.delete(id);
            continue;
        }
        if (!m.current)
            continue;
        try {
            const p = player(m, m.current.result.action === "respawn");
            m.current.result.elapsed_ticks = system.currentTick - m.current.start;
            if (m.current.check())
                finish(m, "completed");
            else if (system.currentTick >= m.current.end)
                finish(m, "failed", "TIMEOUT");
            // Read validity each tick even for actions whose check only uses elapsed time.
            if (!p.isValid)
                finish(m, "failed", "PLAYER_LOST");
        }
        catch (e) {
            finish(m, "failed", e instanceof Error ? e.message : String(e));
        }
    }
}, 1);
