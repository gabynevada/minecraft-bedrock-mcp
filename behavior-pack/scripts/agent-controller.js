import { registryPrefix, serializeAgent, loadAgentRecords, } from "./agent-registry.js";
import { startEscort } from "./agent-escort.js";
import { notifyAgentChange } from "./agent-events.js";
import { withPerceptionFrame, playerHasShield, lowerShield, } from "./agent-perception.js";
import { startAssignedBehavior } from "./agent-behavior.js";
import { startResupply } from "./agent-resupply.js";
import { registerProtection, clearProtection, protectionView, } from "./agent-protection.js";
import { registerHunt, clearHunt, huntView } from "./agent-hunt.js";
import { authorizeStrike, clearAssignment, trackAssignment, } from "./agent-assignment.js";
import { observeItem } from "./agent-items.js";
import { entityVisual, entityInSight, playerVisible, playerCrosshair, playerReach, } from "./entity-visual.js";
import { observeAgent, checkGuard, direction, safeMove, } from "./agent-observation.js";
import { world, system, GameMode, Direction, EquipmentSlot, } from "@minecraft/server";
import { spawnSimulatedPlayer, getPlayerSkin, } from "@minecraft/server-gametest";
import { applyAppearance, readAppearance, appearanceCapabilities, captureEquipment, restoreEquipment, } from "./agent-appearance.js";
import { craft, lastEvent, listen, requireSurvival, resolveControl, say, senses, } from "./player-mode.js";
import { gameplayPolicyError, playerPolicyError } from "./agent-protocol.js";
export const agentGeneration = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const agents = new Map();
let listening = false;
const removedAgents = new Map();
const checkpointSlots = new WeakMap();
function checkpointSlot(m) {
    let slot = checkpointSlots.get(m);
    if (slot === undefined) {
        slot = 0;
        for (let i = 0; i < m.identity.length; i++)
            slot = (slot * 31 + m.identity.charCodeAt(i)) % 200;
        checkpointSlots.set(m, slot);
    }
    return slot;
}
let loaded = false;
function persist(m) {
    world.setDynamicProperty(registryPrefix + m.identity, serializeAgent(m));
}
function loadRegistry() {
    if (loaded)
        return;
    loadAgentRecords(world, agents, removedAgents);
    loaded = true;
}
/** Snapshot live gear when it changes; a dead agent's drops void the snapshot. */
function checkpoint(m) {
    const p = m.player;
    if (!p?.isValid || m.equipmentState !== "live")
        return;
    let next;
    if ((p.getComponent("minecraft:health")?.currentValue ?? 0) > 0)
        try {
            next = captureEquipment(p, true);
        }
        catch {
            next = undefined; // Unsupported gear cannot be faithfully replayed.
        }
    const key = next ? JSON.stringify(next) : undefined;
    if (key === m.checkpointKey)
        return;
    m.checkpoint = next;
    m.checkpointKey = key;
    persist(m);
}
function suspend(m) {
    if (!m.player?.isValid)
        return;
    m.checkpoint = m.checkpointKey = undefined;
    const previousEquipment = m.equipment, previousState = m.equipmentState, previousAppearance = m.appearance;
    if ((m.player.getComponent("minecraft:health")?.currentValue ?? 0) <= 0) {
        m.equipment = undefined;
        m.equipmentState = "none";
    }
    else {
        m.equipment = captureEquipment(m.player);
        m.equipmentState = "transferring";
    }
    m.appearance = readAppearance(m.player);
    m.nativeSkin = getPlayerSkin(m.player);
    try {
        persist(m);
    }
    catch (e) {
        m.equipment = previousEquipment;
        m.equipmentState = previousState;
        m.appearance = previousAppearance;
        throw e;
    }
    m.player.disconnect();
    m.player = undefined;
    m.equipmentState = m.equipment ? "saved" : "none";
    persist(m);
}
function cancelQueue(m, reason) {
    for (const input of m.queue) {
        const r = m.history.get(input.request_id)?.result;
        if (r) {
            r.state = "cancelled";
            r.reason = reason;
            notifyAgentChange(m.identity, m.owner, "action", r.action_id);
        }
    }
    m.queue = [];
    if (m.batch) {
        m.batch.result.state = "cancelled";
        m.batch.result.reason = reason;
        notifyAgentChange(m.identity, m.owner, "action", m.batch.result.action_id);
        m.batch = undefined;
    }
}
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
function stopEscort(m, reason) {
    if (!m.escort)
        return;
    m.escort.cancel(reason);
    m.lastNavigation = { ...m.escort.view };
    m.escort = undefined;
    notifyAgentChange(m.identity, m.owner, "navigation");
}
function stopNative(p) {
    if (!p?.isValid)
        return;
    for (const stop of [
        () => p.stopMoving(),
        () => p.stopBreakingBlock(),
        () => p.stopInteracting(),
        () => p.stopUsingItem(),
        () => p.stopSwimming(),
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
    if (state !== "completed")
        m.current.cancelUse?.();
    m.current.cleanup?.();
    stopNative(m.player);
    m.last = r;
    m.current = undefined;
    if (["create", "join", "leave", "rename", "appearance"].includes(r.action) &&
        agents.has(m.identity)) {
        try {
            persist(m);
        }
        catch (e) {
            r.state = "failed";
            r.reason = `PERSISTENCE_FAILED: ${String(e)}`;
        }
    }
    notifyAgentChange(m.identity, m.owner, "action", r.action_id);
}
function snapshot(m, action, fresh = false) {
    const p = m.player;
    const record = {
        ...((m.escort?.view ?? m.lastNavigation)
            ? {
                navigation: { ...(m.escort?.view ?? m.lastNavigation) },
            }
            : {}),
        agent_id: m.identity,
        name: m.name,
        appearance: m.appearance,
        appearance_revision: m.revision,
        equipment_state: m.equipmentState,
        recovery_error: m.loadError,
        capabilities: appearanceCapabilities,
    };
    if (!p?.isValid)
        return {
            ...record,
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
        ...record,
        applied_appearance: readAppearance(p),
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
        action: action ?? m.batch?.result ?? m.current?.result ?? m.last ?? null,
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
        error(`OCCLUDED: ${hit.block.typeId} at ${hit.block.location.x},${hit.block.location.y},${hit.block.location.z}`);
}
function aimPoint(p, block, face) {
    const eye = p.getHeadLocation();
    let obstruction;
    for (const y of [0.5, 0.1, 0.25, 0.75, 0.9])
        for (const x of [0.5, 0.2, 0.8])
            for (const z of [0.5, 0.2, 0.8]) {
                const point = { x: block.x + x, y: block.y + y, z: block.z + z };
                const d = distance(eye, point);
                if (d > 4.5 || d < 0.001)
                    continue;
                const hit = p.dimension.getBlockFromRay(eye, {
                    x: (point.x - eye.x) / d,
                    y: (point.y - eye.y) / d,
                    z: (point.z - eye.z) / d,
                }, {
                    maxDistance: 4.5,
                    includePassableBlocks: true,
                    includeLiquidBlocks: false,
                });
                if (hit && !sameBlock(hit.block.location, block))
                    obstruction ?? (obstruction = `${hit.block.typeId} at ${hit.block.location.x},${hit.block.location.y},${hit.block.location.z}`);
                if (hit &&
                    sameBlock(hit.block.location, block) &&
                    (!face || hit.face === face))
                    return point;
            }
    visible(p, center(block), block);
    if (obstruction)
        error(`OCCLUDED: ${obstruction}`);
    return error("NO_VISIBLE_HIT_POINT");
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
    const p = m.player?.isValid ? m.player : undefined;
    validateName(name, p);
    if ([...agents.values()].some((a) => a !== m && a.name.toLowerCase() === name.toLowerCase()))
        error("NAME_IN_USE");
    result.evidence["previous_display_name"] = m.name;
    if (p) {
        p.nameTag = name;
        if (p.nameTag !== name)
            error("RENAME_REJECTED");
    }
    m.name = name;
    m.profile.name = name;
    result.evidence["display_name"] = name;
    result.evidence["player_name"] = p?.name;
}
function start(m, input, dequeued = false, jobStep = false) {
    const id = input.request_id;
    if (!id)
        return error("REQUEST_ID_REQUIRED");
    const { wait_ms: _wait, agent: _agent, agent_id: _agentId, ...payload } = input;
    const signature = JSON.stringify(payload);
    const old = m.history.get(id);
    if (old && !dequeued && !jobStep) {
        if (old.signature !== signature)
            error("REQUEST_ID_CONFLICT");
        return old.result;
    }
    if (!jobStep && !dequeued && m.seen.has(id))
        return error("ACTION_EXPIRED");
    if (input.guard && (m.current || m.batch))
        error("CONTROL_BUSY");
    const remember = m.seen.size < 4096;
    if (!jobStep && !remember && !["stop", "leave"].includes(input.action))
        return error("ACTION_HISTORY_FULL");
    if ((m.current || m.batch) &&
        !dequeued &&
        !["stop", "leave", "remove"].includes(input.action)) {
        if (m.queue.length >= 16)
            error("QUEUE_FULL");
        const result = {
            action_id: id,
            action: input.action,
            state: "queued",
            reason: null,
            elapsed_ticks: 0,
            evidence: {},
        };
        m.queue.push(input);
        m.history.set(id, { signature, result });
        m.seen.add(id);
        return result;
    }
    if (["stop", "leave", "remove"].includes(input.action)) {
        finish(m, "cancelled", "STOPPED");
        cancelQueue(m, "STOPPED");
    }
    const result = {
        action_id: id,
        action: input.action,
        state: "running",
        reason: null,
        elapsed_ticks: 0,
        evidence: {},
    };
    if (!jobStep)
        m.history.set(id, { signature, result });
    if (!jobStep && remember)
        m.seen.add(id);
    if (m.history.size > 128)
        m.history.delete(m.history.keys().next().value);
    const now = system.currentTick;
    m.current = {
        result,
        firstPerson: input.firstPerson,
        start: now,
        end: now + Math.ceil((input.timeout_ms ?? 10000) / 50),
        check: () => true,
        lastPosition: { x: 0, y: 0, z: 0 },
        progressTick: now,
    };
    try {
        if (input.guard)
            checkGuard(player(m), snapshot(m), input.guard);
        if (input.behavior?.continuous) {
            if (input.action !== "behavior" ||
                input.behavior.kind !== "escort" ||
                !input.guard)
                error("INVALID_ESCORT_INTENT");
            if (m.escort?.view.registration !== input.behavior.registration) {
                stopEscort(m, "INTENT_REPLACED");
                m.escort = startEscort(player(m), m.identity, m.owner, input.behavior);
                if (m.lastNavigation) {
                    for (const key of [
                        "replans",
                        "failed_plans",
                        "useful_distance",
                        "teleports",
                    ])
                        m.escort.view[key] = m.lastNavigation[key];
                    if (m.lastNavigation.last_teleport)
                        m.escort.view.last_teleport = { ...m.lastNavigation.last_teleport };
                }
            }
            else
                m.escort.renew();
            result.state = "completed";
            result.evidence["outcome"] = "escort_intent_accepted";
            result.evidence["expires_tick"] = m.escort.view.expires_tick;
            m.current = undefined;
            m.last = result;
            return result;
        }
        stopEscort(m, "ACTION_PREEMPTED");
        if (input.action === "batch") {
            m.current = undefined;
            m.batch = { result, steps: input.steps, index: 0, results: [] };
            return result;
        }
        if (input.action === "join" || input.action === "create") {
            let fresh = false;
            if (m.equipmentState === "recovery_required" ||
                m.equipmentState === "transferring")
                error("EQUIPMENT_RECOVERY_REQUIRED: previous lifetime ended unexpectedly; saved gear will not be replayed");
            if (input.spawn)
                m.profile.spawn = input.spawn;
            if (!m.player?.isValid) {
                const name = m.name;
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
                try {
                    if (m.nativeSkin)
                        m.player.setSkin(m.nativeSkin);
                    m.appearance = applyAppearance(m.player, m.appearance);
                    m.nativeSkin = getPlayerSkin(m.player);
                    if (m.equipment) {
                        m.equipmentState = "transferring";
                        persist(m);
                        restoreEquipment(m.player, m.equipment);
                    }
                    m.equipment = undefined;
                    m.equipmentState = "live";
                    m.checkpoint = m.checkpointKey = undefined;
                    persist(m);
                }
                catch (e) {
                    m.player.disconnect();
                    m.player = undefined;
                    throw e;
                }
                fresh = true;
            }
            result.evidence["fresh_spawn"] = fresh;
            finish(m, "completed");
            return result;
        }
        if (input.action === "appearance") {
            const p = player(m);
            const previous = m.appearance;
            const applied = applyAppearance(p, { ...previous, ...input.appearance });
            m.appearance = applied;
            m.nativeSkin = getPlayerSkin(p);
            m.revision++;
            try {
                persist(m);
            }
            catch (e) {
                applyAppearance(p, previous);
                m.appearance = previous;
                m.revision--;
                throw e;
            }
            result.evidence["appearance"] = m.appearance;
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
            suspend(m);
            finish(m, "completed");
            return result;
        }
        if (input.action === "remove") {
            stopNative(m.player);
            result.evidence["discarded_equipment"] =
                m.equipment ?? (m.player?.isValid ? "live equipment discarded" : null);
            if (m.player?.isValid)
                m.player.disconnect();
            m.player = undefined;
            const removed = {
                version: 1,
                removed: true,
                identity: m.identity,
                name: m.name,
                createId: m.createId,
                createSignature: m.createSignature,
                removeId: id,
                removeSignature: signature,
            };
            world.setDynamicProperty(registryPrefix + m.identity, JSON.stringify(removed));
            removedAgents.set(m.identity, removed);
            agents.delete(m.identity);
            finish(m, "completed");
            return result;
        }
        if (input.action === "stop") {
            stopNative(m.player);
            finish(m, "completed");
            return result;
        }
        const p = player(m, input.action === "respawn");
        if (input.firstPerson && !input.jump)
            input = resolveControl(p, input);
        const run = m.current;
        if (input.guard?.item &&
            ["attack", "use"].includes(input.action) &&
            input.guard.item.slot !== p.selectedSlotIndex)
            error("EQUIPPED_ITEM_CHANGED");
        // Engagement owns bounded aim/reacquisition. Its per-tick full defense
        // check still precedes every movement, strike and bow release.
        if ((input.guard?.defense || input.guard?.hunt) &&
            !(input.action === "behavior" &&
                (input.behavior?.kind === "engage" || input.behavior?.kind === "pursue")))
            authorizeStrike(m.identity, m.owner, input.guard, input.entity_id ??
                input.guard.defense?.attacker_id ??
                input.guard.hunt?.quarry_id);
        run.lastPosition = { ...p.location };
        result.evidence["initial_position"] = { ...p.location };
        const inventory = () => p.getComponent("minecraft:inventory")?.container ??
            error("INVENTORY_UNAVAILABLE");
        const aim = () => {
            if (input.firstPerson)
                return;
            if (input.position)
                p.lookAtLocation(input.action === "interact"
                    ? aimPoint(p, input.position, input.face)
                    : center(input.position));
            else if (input.entity_id)
                p.lookAtEntity(targetEntity(p, input.entity_id));
        };
        switch (input.action) {
            case "behavior": {
                const resupply = input.behavior?.kind === "resupply";
                const behavior = resupply
                    ? startResupply(p, input, result)
                    : startAssignedBehavior(p, m.identity, m.owner, input, result);
                run.check = behavior.check;
                run.cancelUse = behavior.cancel;
                run.end = now + (resupply ? 600 : 120);
                break;
            }
            case "navigate": {
                const pos = input.position;
                if (distance(p.location, pos) > 128)
                    error("TARGET_TOO_FAR");
                blockAt(p, pos);
                let nav = { isFullPath: false };
                let replans = 0, lastPlan = now, approaching = false;
                let waypoint = pos;
                const plan = () => {
                    const length = distance(p.location, pos);
                    const fraction = Math.min(1, 10 / length);
                    waypoint = {
                        x: p.location.x + (pos.x - p.location.x) * fraction,
                        y: p.location.y + (pos.y - p.location.y) * fraction,
                        z: p.location.z + (pos.z - p.location.z) * fraction,
                    };
                    result.evidence["waypoint"] = { ...waypoint };
                    if (p.isInWater) {
                        p.swim();
                        p.moveToLocation(waypoint, { speed: input.speed ?? 1 });
                        nav = { isFullPath: false };
                    }
                    else
                        nav = p.navigateToLocation(waypoint, input.speed ?? 1);
                    lastPlan = system.currentTick;
                    replans++;
                    result.evidence["full_path"] = nav.isFullPath;
                    result.evidence["replans"] = replans;
                };
                plan();
                run.check = () => {
                    const remaining = distance(p.location, pos);
                    result.evidence["remaining_distance"] = remaining;
                    if (remaining <= (input.tolerance ?? 0.5))
                        return true;
                    if (remaining > 1.25 && distance(p.location, waypoint) < 1.1) {
                        approaching = false;
                        plan();
                    }
                    if (!approaching && nav.isFullPath && remaining < 1.25) {
                        p.moveToLocation(pos, { speed: input.speed ?? 1 });
                        approaching = true;
                    }
                    if (distance(p.location, run.lastPosition) > 0.05) {
                        run.lastPosition = { ...p.location };
                        run.progressTick = system.currentTick;
                    }
                    const stuck = system.currentTick - run.progressTick;
                    if (stuck > 100)
                        error(nav.isFullPath ? "STUCK" : "PARTIAL_PATH");
                    if (!approaching &&
                        system.currentTick - lastPlan >= 20 &&
                        (!nav.isFullPath || stuck > 20)) {
                        if (replans >= 24)
                            error("REPLAN_LIMIT");
                        if (p.isInWater && stuck > 10) {
                            p.jump();
                            p.applyImpulse({ x: 0, y: 0.15, z: 0 });
                            result.evidence["water_recovery"] = true;
                        }
                        plan();
                    }
                    return false;
                };
                break;
            }
            case "chat":
                say(m, p, input.message, agents);
                finish(m, "completed");
                break;
            case "craft":
                craft(inventory(), input.recipe);
                finish(m, "completed");
                break;
            case "wait": {
                const health = () => p.getComponent("minecraft:health")?.currentValue;
                const initial = health();
                const cursor = input.after ?? lastEvent(m);
                run.check = () => {
                    const wake = lastEvent(m) > cursor
                        ? "event"
                        : health() !== initial
                            ? "health"
                            : system.currentTick - now >= Math.ceil(input.duration_ms / 50)
                                ? "timeout"
                                : undefined;
                    if (!wake)
                        return false;
                    result.evidence["wake"] = wake;
                    result.evidence["after"] = cursor;
                    return true;
                };
                break;
            }
            case "move": {
                if (input.firstPerson) {
                    run.cleanup = () => {
                        if (!p.isValid)
                            return;
                        try {
                            p.isSprinting = false;
                            p.isSneaking = false;
                        }
                        catch {
                            /* player died */
                        }
                    };
                    p.isSneaking = input.gait === "sneak";
                    p.isSprinting = input.gait === "sprint";
                }
                if (input.guard?.safe_move &&
                    !safeMove(p, input.forward, input.strafe ?? 0))
                    error("UNSAFE_MOVEMENT");
                // moveRelative clears the native look target. Keep the same heading
                // on a short forward walk so every step needn't start with a nod.
                const heading = input.firstPerson &&
                    input.gait === "walk" &&
                    input.forward === 1 &&
                    !input.strafe &&
                    input.duration_ms <= 350
                    ? p.getRotation()
                    : undefined;
                p.moveRelative(input.strafe ?? 0, input.forward, input.speed ?? 1);
                run.check = () => {
                    if (heading) {
                        const eye = p.getHeadLocation(), d = direction(heading.y, heading.x);
                        p.lookAtLocation({
                            x: eye.x + d.x * 96,
                            y: eye.y + d.y * 96,
                            z: eye.z + d.z * 96,
                        });
                    }
                    if (input.guard?.safe_move &&
                        !safeMove(p, input.forward, input.strafe ?? 0))
                        error("UNSAFE_MOVEMENT");
                    return system.currentTick - now >= Math.ceil(input.duration_ms / 50);
                };
                break;
            }
            case "turn":
                if (input.position)
                    p.lookAtLocation(input.position);
                else if (input.entity_id)
                    p.lookAtEntity(targetEntity(p, input.entity_id));
                else {
                    // SimulatedPlayer.setRotation can leave head pitch controlled by a
                    // previous look-at. Replace the native look target for both axes.
                    const eye = p.getHeadLocation(), d = direction(input.yaw, input.pitch ?? 0);
                    p.lookAtLocation({
                        x: eye.x + d.x * 20,
                        y: eye.y + d.y * 20,
                        z: eye.z + d.z * 20,
                    });
                }
                run.check = () => {
                    const rotation = p.getRotation();
                    result.evidence["rotation"] = rotation;
                    if (input.yaw !== undefined) {
                        const yawError = Math.abs(((rotation.y - input.yaw + 540) % 360) - 180);
                        if (yawError > 2 || Math.abs(rotation.x - (input.pitch ?? 0)) > 2) {
                            if (system.currentTick - now > 20)
                                error("AIM_NOT_REACHED");
                            return false;
                        }
                    }
                    return system.currentTick - now >= 2;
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
                // Selecting an empty hotbar slot frees the hand without swapping items.
                if (!c.getItem(source) && !(input.firstPerson && source === dest))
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
                const jumping = input.firstPerson && input.jump;
                const place = () => {
                    const placedAt = system.currentTick;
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
                    const placed = {
                        x: pos.x + off.x,
                        y: pos.y + off.y,
                        z: pos.z + off.z,
                    };
                    const c = inventory(), slot = input.slot ?? p.selectedSlotIndex, item = c.getItem(slot);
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
                        if (system.currentTick - placedAt < 4 || (jumping && !p.isOnGround))
                            return false;
                        if (before === after)
                            error("NO_BLOCK_CHANGE");
                        return true;
                    };
                };
                if (!jumping)
                    place();
                else {
                    const floor = p.location.y;
                    if (!p.isOnGround || !p.jump())
                        error("JUMP_REJECTED");
                    run.check = () => {
                        if (system.currentTick - now > 8)
                            error("JUMP_INTERRUPTED");
                        if (p.location.y - floor < 1)
                            return false;
                        input = resolveControl(p, input);
                        if (input.face !== "Up")
                            error("FACE_NOT_VISIBLE");
                        place();
                        return false;
                    };
                }
                break;
            }
            case "block": {
                if (!playerHasShield(p))
                    error("SHIELD_REQUIRED");
                run.cleanup = () => lowerShield(p);
                p.isSneaking = true;
                run.check = () => {
                    if (!playerHasShield(p))
                        error("SHIELD_REQUIRED");
                    if (!p.isSneaking)
                        error("BLOCK_INTERRUPTED");
                    return system.currentTick - now >= Math.ceil(input.duration_ms / 50);
                };
                break;
            }
            case "interact":
            case "attack": {
                if (input.firstPerson &&
                    input.action === "interact" &&
                    (input.if_block || input.if_entity)) {
                    // Resolve again on the execution tick. Never fall through to
                    // generic use, place an item or redirect a click to a bystander.
                    if (inventory().getItem(p.selectedSlotIndex))
                        error("ACTION_REJECTED");
                    const entity = playerCrosshair(p, playerReach)?.entity;
                    if (input.if_entity) {
                        if (!entity || entity.typeId !== "minecraft:" + input.if_entity)
                            return error("NO_TARGET");
                        if (!p.interactWithEntity(entity))
                            error("ACTION_REJECTED");
                        finish(m, "completed");
                        break;
                    }
                    const hit = p.getBlockFromViewDirection({
                        maxDistance: 4.5,
                        includePassableBlocks: true,
                        includeLiquidBlocks: true,
                    });
                    if (entity || !hit || hit.block.typeId !== input.if_block)
                        return error("NO_TARGET");
                    const block = hit.block;
                    const switchKey = block.typeId === "minecraft:lever"
                        ? "open_bit"
                        : block.typeId.endsWith("_button")
                            ? "button_pressed_bit"
                            : undefined;
                    const previous = switchKey && block.permutation.getAllStates()[switchKey];
                    const expected = input.if_open ??
                        (typeof previous === "boolean" ? previous : undefined);
                    const opened = () => {
                        const states = block.permutation.getAllStates();
                        return states["upper_block_bit"]
                            ? undefined
                            : states[switchKey ?? "open_bit"];
                    };
                    if (expected !== undefined && opened() !== expected)
                        return error("NO_TARGET");
                    if (!p.interactWithBlock(block.location, hit.face))
                        return error("ACTION_REJECTED");
                    if (expected === undefined)
                        finish(m, "completed");
                    else
                        run.check = () => {
                            if (block.typeId === input.if_block && opened() === !expected)
                                return true;
                            if (system.currentTick - now >= 5)
                                error("NO_BLOCK_CHANGE");
                            return false;
                        };
                    break;
                }
                if (input.firstPerson && input.action === "attack") {
                    const hit = playerCrosshair(p, playerReach);
                    if (!hit ||
                        (input.if_mob !== undefined &&
                            hit.entity.typeId !== "minecraft:" + input.if_mob))
                        return error("NO_TARGET");
                    if (!p.attackEntity(hit.entity))
                        error("ACTION_REJECTED");
                    finish(m, "completed");
                    break;
                }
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
                    if (system.currentTick - now < (input.guard?.defense ? 2 : 10))
                        return false;
                    if (!performed) {
                        if (input.guard?.defense || input.guard?.hunt)
                            authorizeStrike(m.identity, m.owner, input.guard, input.entity_id);
                        if (input.guard?.item)
                            checkGuard(p, snapshot(m), input.guard);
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
                            !sameBlock(p.getBlockFromViewDirection({
                                maxDistance: 4.5,
                                includePassableBlocks: true,
                            })?.block.location ?? { x: NaN, y: NaN, z: NaN }, input.position)) {
                            if (system.currentTick - now < 30) {
                                aim();
                                return false;
                            }
                            error("TARGET_NOT_AIMED");
                        }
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
                        if (!(input.action === "attack"
                            ? p.attack()
                            : input.position && input.face
                                ? p.interactWithBlock(input.position, Direction[input.face])
                                : p.interact()))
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
            case "shoot":
            case "use": {
                const slot = p.selectedSlotIndex, item = inventory().getItem(slot);
                if (!item)
                    error("NO_ITEM");
                const observed = observeItem(item, slot);
                const manualShot = input.firstPerson &&
                    (input.action === "shoot" || observed.capability === "bow");
                if (manualShot || input.item_use === "bow") {
                    if (observed.capability !== "bow")
                        error(manualShot ? "BOW_REQUIRED" : "BOW_TARGET_REQUIRED");
                    if (!manualShot && !input.entity_id)
                        error("BOW_TARGET_REQUIRED");
                    const ammo = () => {
                        let n = 0;
                        for (let i = 0; i < inventory().size; i++) {
                            const a = inventory().getItem(i);
                            if (a?.typeId === "minecraft:arrow" &&
                                !a.getComponent("minecraft:potion"))
                                n += a.amount;
                        }
                        return n;
                    };
                    const beforeAmmo = ammo();
                    if (!beforeAmmo)
                        error("NO_AMMUNITION");
                    let charging = false, released = false, chargeTick = 0;
                    const validate = () => {
                        if (!ammo())
                            error("NO_AMMUNITION");
                        if (input.guard?.defense || input.guard?.hunt)
                            authorizeStrike(m.identity, m.owner, input.guard, input.entity_id);
                        if (!manualShot) {
                            const target = targetEntity(p, input.entity_id);
                            visible(p, target.getHeadLocation(), undefined, 16);
                            if (p.getEntitiesFromViewDirection({ maxDistance: 16 })[0]?.entity
                                .id !== target.id)
                                error("TARGET_NOT_AIMED");
                        }
                        const held = inventory().getItem(slot);
                        if (p.selectedSlotIndex !== slot ||
                            !held ||
                            observeItem(held, slot).fingerprint !== observed.fingerprint)
                            error("INVENTORY_CHANGED");
                    };
                    run.cancelUse = () => {
                        if (charging && !released) {
                            p.selectedSlotIndex = (slot + 1) % 9;
                            p.stopUsingItem();
                            if (manualShot)
                                p.selectedSlotIndex = slot;
                            result.evidence["cancelled_before_release"] = true;
                        }
                    };
                    aim();
                    run.check = () => {
                        if (released) {
                            result.evidence["ammunition_after"] = ammo();
                            result.evidence["verification"] =
                                "bow_released; impact_not_asserted";
                            return true;
                        }
                        if (system.currentTick - now < 2)
                            return false;
                        validate();
                        if (!charging) {
                            if (!p.useItemInSlot(slot))
                                error("USE_REJECTED");
                            charging = true;
                            chargeTick = system.currentTick;
                            return false;
                        }
                        const ticks = manualShot && input.action === "use"
                            ? Math.ceil(input.duration_ms / 50)
                            : 20;
                        if (system.currentTick - chargeTick < ticks)
                            return false;
                        validate();
                        released = true;
                        p.stopUsingItem();
                        result.evidence["ammunition_before"] = beforeAmmo;
                        return false;
                    };
                    break;
                }
                if (input.item_use === "consume" &&
                    !["healing", "regeneration", "food"].includes(observed.capability ?? ""))
                    error("ITEM_USE_UNSUPPORTED");
                const before = {
                    health: p.getComponent("minecraft:health")?.currentValue,
                    hunger: p.getComponent("minecraft:player.hunger")?.currentValue,
                    count: item.amount,
                    type: item.typeId,
                };
                if (!p.useItemInSlot(slot))
                    error("USE_REJECTED");
                result.evidence["verification"] = "item_use_attempt";
                run.check = () => {
                    if (input.item_use === "consume") {
                        const current = inventory().getItem(slot);
                        const consumed = current?.typeId !== before.type ||
                            (current?.amount ?? 0) < before.count;
                        if (consumed) {
                            result.evidence = {
                                ...result.evidence,
                                verification: "consumed",
                                before,
                                after: {
                                    health: p.getComponent("minecraft:health")?.currentValue,
                                    hunger: p.getComponent("minecraft:player.hunger")
                                        ?.currentValue,
                                    count: current?.amount ?? 0,
                                    type: current?.typeId,
                                    effects: p.getEffects().map((e) => ({
                                        id: e.typeId,
                                        amplifier: e.amplifier,
                                        duration: e.duration,
                                    })),
                                },
                            };
                            return true;
                        }
                        if (system.currentTick - now >= Math.ceil(input.duration_ms / 50))
                            error("CONSUMPTION_NOT_VERIFIED");
                        return false;
                    }
                    return system.currentTick - now >= Math.ceil(input.duration_ms / 50);
                };
                break;
            }
            case "respawn":
                if ((p.getComponent("minecraft:health")?.currentValue ?? 0) > 0)
                    error("NOT_DEAD");
                if (!p.respawn())
                    error("RESPAWN_REJECTED");
                run.check = () => {
                    if ((p.getComponent("minecraft:health")?.currentValue ?? 0) <= 0)
                        return false;
                    p.nameTag = m.name;
                    if (m.nativeSkin)
                        p.setSkin(m.nativeSkin);
                    m.appearance = applyAppearance(p, m.appearance);
                    m.equipment = undefined;
                    m.equipmentState = "live";
                    m.checkpoint = m.checkpointKey = undefined;
                    persist(m);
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
export function handleAgent(task, jobStep = false) {
    try {
        if (task.generation !== agentGeneration)
            error("WORLD_RESTARTED");
        if (Date.now() > task.expires)
            error("REQUEST_EXPIRED");
        if (task.profile.mode === "off")
            error("AGENT_DISABLED");
        loadRegistry();
        const input = task.input;
        const restricted = task.access?.role === "agent";
        const principal = task.access?.principal;
        if (restricted) {
            if (!principal)
                error("PRINCIPAL_REQUIRED");
            const id = task.access?.playerId;
            if (id &&
                (principal !== "player:" + id || task.identity !== id || jobStep))
                error("PLAYER_ACTION_FORBIDDEN");
            const reason = id
                ? playerPolicyError(input, id, task.op)
                : gameplayPolicyError(input);
            if (reason)
                error(reason);
        }
        const authorize = (m) => {
            if (restricted && task.access?.playerId) {
                if (m.identity !== task.access.playerId ||
                    m.profile.gamemode !== "survival" ||
                    m.profile.dimension !== "overworld")
                    error("PLAYER_MODE_UNAVAILABLE");
                if (m.player?.isValid)
                    requireSurvival(m.player);
                if (!listening) {
                    listen(agents);
                    listening = true;
                }
                m.playerBound = true;
                return;
            }
            if (restricted && m.principal !== principal)
                error("AGENT_ACCESS_DENIED");
        };
        if (input.action === "remove") {
            const previous = [...removedAgents.values()].find((r) => r.removeId === input.request_id);
            if (previous) {
                const { wait_ms: _wait, agent: _agent, agent_id: _id, ...payload } = input;
                if (JSON.stringify(payload) !== previous.removeSignature ||
                    (input.agent_id && input.agent_id !== previous.identity) ||
                    (input.agent &&
                        input.agent.toLowerCase() !== previous.name.toLowerCase()))
                    error("REQUEST_ID_CONFLICT");
                return {
                    id: task.id,
                    statusCode: 0,
                    statusMessage: "Already removed",
                    data: {
                        agent_id: previous.identity,
                        name: previous.name,
                        lifecycle: "absent",
                        removed: true,
                    },
                };
            }
        }
        if (input.action === "list")
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Named agents",
                data: {
                    agents: [...agents.values()]
                        .filter((m) => !restricted || m.principal === principal)
                        .map((m) => snapshot(m)),
                    capabilities: appearanceCapabilities,
                },
            };
        let m;
        if (input.action === "create") {
            if ([...removedAgents.values()].some((r) => r.createId === input.request_id))
                error("AGENT_REMOVED");
            if (agents.size + removedAgents.size >= 4096)
                error("AGENT_REGISTRY_FULL");
            const signature = JSON.stringify({ ...input, wait_ms: undefined });
            m = [...agents.values()].find((a) => a.createId === input.request_id);
            if (m) {
                authorize(m);
                if (m.createSignature !== signature)
                    error("REQUEST_ID_CONFLICT");
                return {
                    id: task.id,
                    statusCode: 0,
                    statusMessage: "Existing create result",
                    data: snapshot(m, m.history.get(input.request_id)?.result ?? {
                        action_id: input.request_id,
                        action: "create",
                        state: "completed",
                        reason: null,
                        elapsed_ticks: 0,
                        evidence: { reused: true },
                    }),
                };
            }
            if (restricted &&
                [...agents.values()].filter((a) => a.principal === principal).length >=
                    (task.access?.maxAgents ?? 4))
                error("AGENT_QUOTA_EXCEEDED");
            if (agents.size >= 64)
                error("AGENT_LIMIT");
            if ([...agents.values()].some((a) => a.name.toLowerCase() === input.name.toLowerCase()))
                error("NAME_IN_USE");
            validateName(input.name);
            const id = `agent_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
            m = {
                identity: id,
                name: input.name,
                owner: task.owner,
                ...(restricted ? { principal } : {}),
                profile: {
                    ...task.profile,
                    name: input.name,
                    spawn: input.spawn ?? task.profile.spawn,
                },
                appearance: input.appearance ?? {},
                revision: 0,
                equipmentState: "none",
                renewed: Date.now(),
                released: null,
                history: new Map(),
                seen: new Set(),
                queue: [],
                createId: input.request_id,
                createSignature: signature,
            };
            persist(m);
            agents.set(id, m);
        }
        else {
            m = input.agent_id
                ? agents.get(input.agent_id)
                : [...agents.values()].find((a) => a.name.toLowerCase() === input.agent?.toLowerCase());
            if (!m)
                error("AGENT_NOT_FOUND");
        }
        const managed = m;
        authorize(managed);
        if (restricted && input.action === "join" && !managed.player?.isValid)
            error("AGENT_RECOVERY_REQUIRED: ask an administrator to recover this absent character");
        if (task.op === "hunt") {
            if (managed.owner === task.owner)
                stopEscort(managed, "ASSIGNMENT_CHANGED");
            if (managed.owner !== task.owner)
                error("CONTROL_IN_USE");
            if (!task.hunt) {
                clearHunt(managed.identity, task.owner);
                return { id: task.id, statusCode: 0, statusMessage: "Hunt revoked" };
            }
            if (managed.current || managed.batch)
                error("CONTROL_BUSY");
            clearProtection(managed.identity, task.owner);
            const data = registerHunt(managed.identity, task.owner, player(managed), task.hunt, () => managed.owner === task.owner && Date.now() - managed.renewed < 15000, 
            // A restricted principal hunts only its own characters.
            restricted
                ? (name, e) => [...agents.values()].some((m) => m.principal === principal &&
                    m.name === name &&
                    (!e || m.player?.id === e.id))
                : undefined);
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Hunt registered",
                data,
            };
        }
        if (task.op === "protect") {
            if (managed.owner === task.owner)
                stopEscort(managed, "ASSIGNMENT_CHANGED");
            if (managed.owner !== task.owner)
                error("CONTROL_IN_USE");
            if (!task.protection) {
                clearProtection(managed.identity, task.owner);
                return {
                    id: task.id,
                    statusCode: 0,
                    statusMessage: "Protection revoked",
                };
            }
            if (managed.current || managed.batch)
                error("CONTROL_BUSY");
            clearHunt(managed.identity, task.owner);
            const data = registerProtection(managed.identity, task.owner, player(managed), task.protection, () => managed.owner === task.owner && Date.now() - managed.renewed < 15000);
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Protection registered",
                data,
            };
        }
        const sample = () => withPerceptionFrame(() => ({
            ...observeAgent(player(managed), snapshot(managed), task.observation_profile === "glance"
                ? "full"
                : task.observation_profile, !!task.access?.playerId),
            ...(task.access?.playerId
                ? { senses: senses(managed) }
                : {
                    protection: protectionView(managed.identity, task.owner),
                    hunt: huntView(managed.identity, task.owner),
                }),
        }));
        if (task.op === "observe")
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Sampled character observation",
                data: sample(),
            };
        if (task.op === "perception") {
            const p = player(managed);
            const eye = p.getHeadLocation();
            const entities = p.dimension
                .getEntities({ location: eye, maxDistance: 64, closest: 128 })
                .filter((e) => e.id !== p.id && (!task.access?.playerId || playerVisible(e)))
                .filter((e) => entityInSight(e, eye))
                .map((e) => ({
                id: e.id,
                typeId: e.typeId,
                visual: entityVisual(e),
                x: e.location.x,
                y: e.location.y,
                z: e.location.z,
                ...(e.nameTag ? { name: e.nameTag } : {}),
            }));
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Visible candidates",
                data: { entities },
            };
        }
        if (input.action === "inventory") {
            const p = player(managed, true);
            const container = p.getComponent("minecraft:inventory")?.container;
            const item = (stack) => stack
                ? {
                    type_id: stack.typeId,
                    amount: stack.amount,
                    ...(stack.nameTag ? { name: stack.nameTag } : {}),
                    lore: stack.getLore(),
                    durability: stack.getComponent("minecraft:durability")?.damage ?? null,
                    enchantments: stack
                        .getComponent("minecraft:enchantable")
                        ?.getEnchantments()
                        .map((e) => ({ type: e.type.id, level: e.level })) ?? [],
                }
                : null;
            const equipment = p.getComponent("minecraft:equippable");
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Inventory",
                data: {
                    agent_id: managed.identity,
                    selected_slot: p.selectedSlotIndex,
                    slots: Array.from({ length: container?.size ?? 0 }, (_, slot) => ({
                        slot,
                        item: item(container.getItem(slot)),
                    })),
                    equipment: Object.fromEntries(Object.values(EquipmentSlot).map((slot) => [
                        slot,
                        item(equipment?.getEquipment(slot)),
                    ])),
                },
            };
        }
        if (task.op === "cancel") {
            if (managed.owner !== task.owner)
                error("CONTROL_IN_USE");
            const id = input.action_id;
            if (!id)
                error("ACTION_ID_REQUIRED");
            if (managed.escort && managed.last?.action_id === id)
                stopEscort(managed, "REQUEST_CANCELLED");
            const batch = managed.batch;
            if (batch && batch.result.action_id === id) {
                finish(managed, "cancelled", "REQUEST_CANCELLED");
                batch.result.state = "cancelled";
                batch.result.reason = "REQUEST_CANCELLED";
                managed.batch = undefined;
            }
            else if (managed.current?.result.action_id === id) {
                finish(managed, "cancelled", "REQUEST_CANCELLED");
            }
            managed.queue = managed.queue.filter((queued) => queued.request_id !== id);
            const result = id ? managed.history.get(id)?.result : undefined;
            if (result && ["queued", "running"].includes(result.state)) {
                result.state = "cancelled";
                result.reason = "REQUEST_CANCELLED";
            }
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Cancellation requested",
                data: snapshot(managed),
            };
        }
        if (task.op === "delegate") {
            if (!task.delegate_owner)
                error("DELEGATE_OWNER_REQUIRED");
            if (managed.owner &&
                managed.owner !== task.owner &&
                managed.owner !== task.delegate_owner)
                error("CONTROL_IN_USE");
            if (managed.current || managed.batch || managed.queue.length)
                error("CONTROL_BUSY");
            if (!managed.player?.isValid || snapshot(managed).lifecycle !== "alive")
                error("NOT_JOINED");
            stopEscort(managed, "CONTROL_DELEGATED");
            clearAssignment(managed.identity);
            managed.owner = task.delegate_owner;
            managed.renewed = Date.now();
            managed.released = null;
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Control delegated",
                data: snapshot(managed),
            };
        }
        if (task.op === "release") {
            if (managed.owner === task.owner) {
                stopEscort(managed, "SESSION_CLOSED");
                clearAssignment(managed.identity, task.owner);
                finish(managed, "cancelled", "SESSION_CLOSED");
                cancelQueue(managed, "SESSION_CLOSED");
                stopNative(managed.player);
                managed.owner = "";
                managed.released = Date.now();
            }
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Control released",
                data: snapshot(managed),
            };
        }
        if (task.op === "lease") {
            if (managed.owner !== task.owner)
                error("CONTROL_IN_USE");
            managed.renewed = Date.now();
            return {
                id: task.id,
                statusCode: 0,
                statusMessage: "Lease renewed",
                data: snapshot(managed),
            };
        }
        let action;
        if (input.action === "status") {
            if (input.action_id) {
                action = managed.history.get(input.action_id)?.result;
                if (!action)
                    error("ACTION_EXPIRED");
            }
        }
        else {
            if (managed.owner &&
                managed.owner !== task.owner &&
                Date.now() - managed.renewed < 15000)
                error("CONTROL_IN_USE");
            if (managed.owner && managed.owner !== task.owner) {
                stopEscort(managed, "OWNER_CHANGED");
                finish(managed, "cancelled", "OWNER_CHANGED");
                cancelQueue(managed, "OWNER_CHANGED");
            }
            managed.owner = task.owner;
            managed.renewed = Date.now();
            managed.released = null;
            const command = task.access?.playerId
                ? {
                    ...input,
                    firstPerson: true,
                    ...(input.steps
                        ? {
                            steps: input.steps.map((step) => ({
                                ...step,
                                firstPerson: true,
                            })),
                        }
                        : {}),
                }
                : input;
            action = start(managed, command, false, jobStep);
            if (input.action === "create" && action.state === "failed") {
                if (managed.player?.isValid)
                    managed.player.disconnect();
                world.setDynamicProperty(registryPrefix + managed.identity, undefined);
                agents.delete(managed.identity);
            }
        }
        const failed = action?.state === "failed" || action?.state === "cancelled";
        const receipt = snapshot(managed, action, action?.evidence["fresh_spawn"] === true);
        if (task.op === "command" &&
            restricted &&
            task.access?.playerId &&
            action?.state === "completed") {
            // A replay may refer to an older action. Sample the live state,
            // including any currently running action, only for this response.
            if (task.observation_profile === "full" &&
                (action.action === "turn" ||
                    action.action === "move" ||
                    action.action === "wait")) {
                try {
                    receipt.observation = sample();
                }
                catch {
                    // Optional sensing must never obscure a known mutation result.
                }
            }
            // Plain waits need only the inbox. A failed visual sample can still
            // return the wake events without another world request.
            if (action.action === "wait" && !receipt.observation) {
                try {
                    receipt.wait_events = senses(managed);
                }
                catch {
                    // The character may no longer be available.
                }
            }
        }
        return {
            id: task.id,
            statusCode: failed ? -1 : 0,
            statusMessage: failed ? (action.reason ?? action.state) : "Agent state",
            data: receipt,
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
system.runInterval(() => withPerceptionFrame(() => {
    const now = Date.now();
    for (const m of agents.values()) {
        if (m.released === null && now - m.renewed > 15000) {
            stopEscort(m, "LEASE_EXPIRED");
            finish(m, "cancelled", "LEASE_EXPIRED");
            stopNative(m.player);
            m.released = now;
            m.owner = "";
            cancelQueue(m, "LEASE_EXPIRED");
        }
        if (!m.playerBound &&
            !m.principal &&
            m.released !== null &&
            now - m.released > 60000 &&
            m.player?.isValid) {
            stopNative(m.player);
            try {
                suspend(m);
                m.loadError = undefined;
            }
            catch (e) {
                m.loadError = String(e);
            }
            m.released = now;
        }
        if (!m.current && m.batch) {
            const batch = m.batch;
            const previous = batch.results[batch.results.length - 1];
            if (previous && previous.state !== "completed") {
                batch.result.state = "failed";
                batch.result.reason = previous.reason;
                batch.result.evidence["steps"] = batch.results;
                m.last = batch.result;
                m.batch = undefined;
                notifyAgentChange(m.identity, m.owner, "action", batch.result.action_id);
            }
            else if (batch.index >= batch.steps.length) {
                batch.result.state = "completed";
                batch.result.evidence["steps"] = batch.results;
                m.last = batch.result;
                m.batch = undefined;
                notifyAgentChange(m.identity, m.owner, "action", batch.result.action_id);
            }
            else {
                const step = {
                    ...batch.steps[batch.index],
                    request_id: `${batch.result.action_id}:${batch.index}`,
                };
                batch.index++;
                try {
                    // The parent batch owns retries and retains its child evidence.
                    // Private step IDs must not consume the standalone receipt budget.
                    batch.results.push(start(m, step, true, true));
                }
                catch (e) {
                    batch.result.state = "failed";
                    batch.result.reason = String(e);
                    m.batch = undefined;
                    notifyAgentChange(m.identity, m.owner, "action", batch.result.action_id);
                }
            }
        }
        if (!m.current && !m.batch && m.queue.length) {
            const next = m.queue.shift();
            try {
                start(m, next, true);
            }
            catch (e) {
                const r = m.history.get(next.request_id)?.result;
                if (r) {
                    r.state = "failed";
                    r.reason = String(e);
                    notifyAgentChange(m.identity, m.owner, "action", r.action_id);
                }
            }
        }
        try {
            if (m.player?.isValid &&
                (system.currentTick % 200 === checkpointSlot(m) ||
                    (m.checkpoint &&
                        (m.player.getComponent("minecraft:health")?.currentValue ??
                            0) <= 0)))
                checkpoint(m);
        }
        catch {
            // A failed snapshot keeps the previous one; the next interval retries.
        }
        try {
            trackAssignment(m.identity, m.owner, !m.current &&
                !m.batch &&
                !m.queue.length &&
                (!m.escort ||
                    ["holding", "searching", "blocked"].includes(m.escort.view.state)));
        }
        catch {
            // Entity invalidation during a tick must not stop other characters.
            // The next observation/authorization check reports lost protection.
        }
        if (m.escort) {
            const previous = m.escort.view.state;
            try {
                player(m);
                if (m.escort.check()) {
                    m.lastNavigation = { ...m.escort.view };
                    m.escort = undefined;
                    notifyAgentChange(m.identity, m.owner, "navigation");
                }
                else if (m.escort.view.state !== previous)
                    notifyAgentChange(m.identity, m.owner, "navigation");
            }
            catch (e) {
                stopEscort(m, e instanceof Error ? e.message : String(e));
            }
        }
        if (!m.current)
            continue;
        try {
            const p = player(m, m.current.result.action === "respawn");
            if (m.current.firstPerson)
                requireSurvival(p);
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
}), 1);
/** Transfer an idle owned character to a pack-resident job lease. */
export function acquireAgentJob(task, owner) {
    if (task.access?.playerId)
        throw new Error("PLAYER_ACTION_FORBIDDEN");
    const result = handleAgent({
        ...task,
        input: { ...task.input, action: "status" },
    });
    if (result.statusCode < 0)
        throw new Error(result.statusMessage);
    const state = result.data;
    const m = agents.get(state.agent_id);
    if (m.owner && m.owner !== task.owner)
        throw new Error("CONTROL_IN_USE");
    if (m.current || m.batch || m.queue.length)
        throw new Error("AGENT_BUSY");
    player(m);
    m.owner = owner;
    m.renewed = Date.now();
    m.released = null;
    return {
        ...task,
        owner,
        identity: m.identity,
        input: { action: "status", agent_id: m.identity },
    };
}
/** Native build planning shares the same exclusive lease as the physical actions. */
export function jobPlayer(task) {
    const m = agents.get(task.identity);
    if (!m || m.owner !== task.owner || task.generation !== agentGeneration)
        return error("CONTROL_IN_USE");
    return player(m);
}
