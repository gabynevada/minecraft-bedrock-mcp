import { system, world } from "@minecraft/server";
import { observeItem } from "./agent-items.js";
import { safeMove, direction } from "./agent-observation.js";
import { checkDefense, checkProtectionActive, checkProtectionStep, protectionTarget, isDefenseVisibilityFailure, trackProtection, witnessed, incomingThreats, protectionView, } from "./agent-protection.js";
import { pointInSight } from "./entity-visual.js";
/** A bounded local feedback loop, never a queued script of unchecked attacks. */
export function startProtectionBehavior(p, agent, owner, input, result) {
    const b = input.behavior;
    if (!b ||
        !input.guard ||
        !["engage", "recover", "escort", "escape", "guard", "regroup"].includes(b.kind))
        throw new Error("INVALID_BEHAVIOR");
    checkProtectionActive(agent, owner, b.registration);
    if (b.kind === "engage" &&
        (!input.entity_id ||
            !input.guard.defense ||
            input.guard.defense.registration !== b.registration ||
            !["melee", "bow"].includes(b.style ?? "")))
        throw new Error("DEFENSE_NOT_AUTHORIZED");
    if (b.kind === "escape" &&
        !["backward", "left", "right"].includes(b.escape_direction ?? ""))
        throw new Error("INVALID_ESCAPE_DIRECTION");
    if (b.maneuver !== undefined &&
        ((b.kind !== "guard" && (b.kind !== "engage" || b.style !== "melee")) ||
            !["sidestep_left", "sidestep_right", "backstep"].includes(b.maneuver)))
        throw new Error("INVALID_DEFENSIVE_MANEUVER");
    if (b.kind === "guard" && !b.maneuver)
        throw new Error("INVALID_DEFENSIVE_MANEUVER");
    const consumes = b.kind === "recover" || (b.kind === "escape" && !!input.guard.item);
    const watchStart = b.kind === "guard" ? protectionView(agent, owner) : undefined;
    const start = system.currentTick, ev = result.evidence;
    ev["behavior"] = b.kind;
    ev["stage"] = "equip";
    if (b.maneuver) {
        ev["maneuver"] = b.maneuver;
        ev["defensive_steps"] = 0;
    }
    ev["observed_health_lost"] = 0;
    ev["strikes"] = 0;
    ev["observed_target_damage"] = 0;
    ev["shots_released"] = 0;
    const c = p.getComponent("minecraft:inventory")?.container;
    if (!c)
        throw new Error("INVENTORY_UNAVAILABLE");
    let slot = input.guard.item?.slot ?? p.selectedSlotIndex;
    if (b.kind === "engage" || consumes) {
        if (!input.guard.item) {
            if (b.kind !== "engage" || b.style !== "melee")
                throw new Error("ITEM_REQUIRED");
            slot =
                Array.from({ length: 9 }, (_, i) => i).find((i) => !c.getItem(i)) ?? -1;
            if (slot < 0)
                throw new Error("EMPTY_HAND_UNAVAILABLE");
        }
        else {
            const item = c.getItem(slot);
            if (!item ||
                observeItem(item, slot).fingerprint !== input.guard.item.fingerprint)
                throw new Error("INVENTORY_CHANGED");
            const capability = observeItem(item, slot).capability;
            if (consumes
                ? !["food", "healing"].includes(capability ?? "")
                : capability !== b.style)
                throw new Error("ITEM_USE_UNSUPPORTED");
            if (slot > 8) {
                c.swapItems(slot, 0, c);
                slot = 0;
            }
        }
        p.selectedSlotIndex = slot;
        ev["selected_slot"] = slot;
        ev["selected_item"] = c.getItem(slot)?.typeId ?? "empty_hand";
    }
    const fingerprint = () => {
        const item = c.getItem(slot);
        return item ? observeItem(item, slot).fingerprint : undefined;
    };
    let expected = fingerprint();
    let pendingWear;
    let wearDeadline = 0;
    const verifyItem = () => {
        const current = fingerprint();
        if (p.selectedSlotIndex !== slot)
            throw new Error("INVENTORY_CHANGED");
        if (current !== expected) {
            if (pendingWear === undefined ||
                current !== pendingWear ||
                system.currentTick > wearDeadline)
                throw new Error("INVENTORY_CHANGED");
            expected = current;
            pendingWear = undefined;
        }
    };
    const health = () => p.getComponent("minecraft:health")?.currentValue ?? 0;
    const hunger = () => p.getComponent("minecraft:player.hunger")?.currentValue ?? 20;
    let using = false, released = false, chargeTick = 0, nextStrike = start + 2;
    let reactionUntil = 0, nextReaction = start;
    let previousSelfHealth = health();
    let previousHealth;
    let visibilityLostAt;
    // Supplied from the model's observation, never from hidden live coordinates.
    let lastAim = input.position ? { ...input.position } : undefined;
    const initial = { ...p.location };
    const cancel = () => {
        if (using && b.style === "bow" && !released) {
            p.selectedSlotIndex = (slot + 1) % 9;
            ev["cancelled_before_release"] = true;
        }
        if (using)
            p.stopUsingItem();
        using = false;
        p.stopMoving();
    };
    const complete = (outcome) => {
        cancel();
        ev["outcome"] = outcome;
        ev["distance_moved"] = Math.hypot(p.location.x - initial.x, p.location.z - initial.z);
        return true;
    };
    const ammo = () => {
        let n = 0;
        for (let i = 0; i < c.size; i++) {
            const item = c.getItem(i);
            if (item?.typeId === "minecraft:arrow" &&
                !item.getComponent("minecraft:potion"))
                n += item.amount;
        }
        return n;
    };
    const before = {
        health: health(),
        hunger: hunger(),
        count: c.getItem(slot)?.amount ?? 0,
        type: c.getItem(slot)?.typeId,
    };
    const step = (forward, strafe = 0) => {
        // Knockback temporarily removes floor support. Wait within the same bounded
        // behavior instead of treating mid-air geometry as a navigable ground step.
        if (p.isOnGround === false) {
            p.stopMoving();
            ev["stage"] = "wait_for_ground";
            return true;
        }
        if (!safeMove(p, forward, strafe)) {
            p.stopMoving();
            return false;
        }
        p.moveRelative(strafe, forward, 1);
        return true;
    };
    const protectedStep = (forward, strafe) => {
        if (p.isOnGround === false)
            return step(forward, strafe);
        const d = direction(p.getRotation().y);
        checkProtectionStep(agent, owner, b.registration, {
            x: p.location.x + (d.x * forward + d.z * strafe) * 0.8,
            y: p.location.y,
            z: p.location.z + (d.z * forward - d.x * strafe) * 0.8,
        }, b.kind === "engage" ? input.guard.defense : undefined, b.kind === "regroup");
        return step(forward, strafe);
    };
    // Jev chooses the maneuver; native code only tests the chosen condition.
    const react = (tick) => {
        if (!b.maneuver)
            return "idle";
        const threat = incomingThreats(agent, owner).threats.find((t) => t.threatened_actor === "guardian" &&
            t.urgency === "high" &&
            t.expires_tick >= tick);
        if (!threat) {
            reactionUntil = 0;
            return "idle";
        }
        if (tick >= reactionUntil) {
            if (tick < nextReaction)
                return "idle";
            reactionUntil = tick + 4;
            nextReaction = tick + 20;
            ev["threat_triggers"] = Number(ev["threat_triggers"] ?? 0) + 1;
            ev["last_threat"] = threat;
        }
        const grounded = p.isOnGround !== false;
        const forward = b.maneuver === "backstep" ? -1 : 0;
        const strafe = b.maneuver === "sidestep_left"
            ? -1
            : b.maneuver === "sidestep_right"
                ? 1
                : 0;
        if (!protectedStep(forward, strafe)) {
            ev["defensive_blocked"] = true;
            return "blocked";
        }
        if (grounded) {
            ev["defensive_steps"] = Number(ev["defensive_steps"] ?? 0) + 1;
            ev["stage"] = "react_to_threat";
        }
        return "moving";
    };
    return {
        cancel,
        check: () => {
            const tick = system.currentTick, elapsed = tick - start;
            // Ownership and expiry apply to every behavior. Self-recovery needs no
            // target coordinates; combat still uses the full checkDefense below.
            checkProtectionActive(agent, owner, b.registration);
            const currentHealth = health();
            ev["observed_health_lost"] =
                Number(ev["observed_health_lost"]) +
                    Math.max(0, previousSelfHealth - currentHealth);
            previousSelfHealth = currentHealth;
            if (b.kind === "guard") {
                if (elapsed >= 70)
                    return complete("threat_watch_complete");
                // Aim while waiting, then preserve the current movement frame for the burst.
                if (tick >= reactionUntil)
                    trackProtection(agent, owner, true);
                ev["stage"] = "watch_threats";
                const response = react(tick);
                if (response === "blocked")
                    return complete("defensive_route_blocked");
                if (response === "moving")
                    return false;
                p.stopMoving();
                if (ev["threat_triggers"])
                    return complete("threat_response_complete");
                const view = protectionView(agent, owner);
                if (view &&
                    watchStart &&
                    (view.observed_damage > watchStart.observed_damage ||
                        (view.observed_self_damage ?? 0) >
                            (watchStart.observed_self_damage ?? 0)))
                    return complete("threat_watch_interrupted");
                return false;
            }
            if (b.kind === "escape" && elapsed < 20) {
                ev["stage"] = "escape";
                const forward = b.escape_direction === "backward" ? -1 : 0;
                const strafe = b.escape_direction === "left"
                    ? -1
                    : b.escape_direction === "right"
                        ? 1
                        : 0;
                const grounded = p.isOnGround !== false;
                if (!protectedStep(forward, strafe))
                    throw new Error("NO_SAFE_STEP");
                if (grounded)
                    ev["escape_steps"] = Number(ev["escape_steps"] ?? 0) + 1;
                return false;
            }
            if (b.kind === "escape" && ev["escape_completed"] !== true) {
                p.stopMoving();
                ev["escape_distance"] = Math.hypot(p.location.x - initial.x, p.location.z - initial.z);
                if (Number(ev["escape_distance"]) < 0.25 || !ev["escape_steps"])
                    throw new Error("NO_ESCAPE_PROGRESS");
                ev["escape_completed"] = true;
                if (!consumes)
                    return complete("escape_window_complete");
            }
            if (consumes) {
                ev["stage"] = "consume";
                const item = c.getItem(slot);
                if (using &&
                    (item?.typeId !== before.type || (item?.amount ?? 0) < before.count)) {
                    ev["before"] = before;
                    ev["after"] = {
                        health: health(),
                        hunger: hunger(),
                        count: item?.amount ?? 0,
                        type: item?.typeId,
                    };
                    ev["verification"] = "consumed";
                    return complete("consumed");
                }
                verifyItem();
                if (!using) {
                    if (!p.useItemInSlot(slot))
                        throw new Error("USE_REJECTED");
                    using = true;
                }
                if (elapsed >= (b.kind === "escape" ? 85 : 65))
                    throw new Error("CONSUMPTION_NOT_VERIFIED");
                return false;
            }
            if (b.kind === "escort" || b.kind === "regroup") {
                const target = protectionTarget(agent, owner, b.registration);
                const distance = Math.hypot(p.location.x - target.location.x, p.location.z - target.location.z);
                ev["remaining_distance"] = distance;
                if (distance <= Math.min(8, Math.max(2, b.follow_distance ?? 3)))
                    return complete(`${b.kind}_distance_reached`);
                if (elapsed >= 20)
                    return complete(`${b.kind}_window_complete`);
                ev["stage"] = "approach";
                p.lookAtLocation(target.getHeadLocation());
                const approach = (forward, strafe) => {
                    if (b.kind !== "regroup")
                        return step(forward, strafe);
                    try {
                        return protectedStep(forward, strafe);
                    }
                    catch (e) {
                        if (e instanceof Error &&
                            ["NO_REGROUP_PROGRESS", "ESCAPE_LEASH_EXCEEDED"].includes(e.message))
                            return false;
                        throw e;
                    }
                };
                if (elapsed > 2 && !approach(1, 0)) {
                    if (!approach(0, 1) && !approach(0, -1))
                        throw new Error("NO_SAFE_STEP");
                }
                return false;
            }
            const target = world.getEntity(input.entity_id);
            if (!target?.isValid)
                return complete("target_unavailable");
            // Only witnessed health can verify death or damage; this never authorizes
            // an attack and avoids treating a defeated attacker as a failed action.
            const hp = witnessed(p, target)
                ? target.getComponent("minecraft:health")?.currentValue
                : undefined;
            if (hp !== undefined &&
                previousHealth !== undefined &&
                hp < previousHealth)
                ev["observed_target_damage"] =
                    Number(ev["observed_target_damage"]) + previousHealth - hp;
            if (hp !== undefined)
                previousHealth = hp;
            if (hp !== undefined && hp <= 0)
                return complete("target_dead");
            // No walking or attacks during reacquisition. A chosen engagement may
            // aim at cached evidence, but full authorization must pass again first.
            try {
                checkDefense(agent, owner, input.guard.defense, input.entity_id);
            }
            catch (e) {
                const reason = e instanceof Error ? e.message : String(e);
                if (!isDefenseVisibilityFailure(reason))
                    throw e;
                ev["visibility_failure"] = reason;
                ev["stage"] = "reacquire";
                visibilityLostAt ?? (visibilityLostAt = tick);
                cancel();
                // Cancelling a charged bow changes slots to prevent accidental release.
                p.selectedSlotIndex = slot;
                if (tick - visibilityLostAt >= 20 || elapsed >= 70)
                    throw e;
                if (reason === "DEFENSE_ATTACKER_NOT_VISIBLE" && lastAim)
                    p.lookAtLocation(lastAim);
                else
                    trackProtection(agent, owner, true);
                return false;
            }
            if (visibilityLostAt !== undefined) {
                ev["visibility_reacquisitions"] =
                    Number(ev["visibility_reacquisitions"] ?? 0) + 1;
                visibilityLostAt = undefined;
            }
            if (released) {
                ev["ammunition_after"] = ammo();
                return complete("bow_released_impact_not_asserted");
            }
            verifyItem();
            if (elapsed >= 70)
                return complete("engagement_window_complete");
            const eye = p.getHeadLocation(), end = target.getHeadLocation();
            lastAim = { ...end };
            p.lookAtLocation(lastAim);
            const distance = Math.hypot(end.x - eye.x, end.y - eye.y, end.z - eye.z);
            const range = b.style === "bow" ? 16 : 3;
            const aimed = p.getEntitiesFromViewDirection({ maxDistance: range })[0]?.entity.id ===
                target.id;
            const response = react(tick);
            if (response === "blocked")
                return complete("defensive_route_blocked");
            if (response === "moving")
                return false;
            if (b.style === "melee" && distance > 2.6) {
                ev["stage"] = "approach";
                if (b.maneuver) {
                    if (!protectedStep(1, 0)) {
                        ev["defensive_blocked"] = true;
                        return complete("defensive_route_blocked");
                    }
                }
                else if (!step(1) && !step(0, 1) && !step(0, -1))
                    throw new Error("NO_SAFE_STEP");
                return false;
            }
            p.stopMoving();
            if (!aimed || distance > range || !pointInSight(p.dimension, eye, end)) {
                ev["stage"] = "aim";
                if (using) {
                    cancel();
                    expected = fingerprint();
                    throw new Error("BOW_AIM_LOST");
                }
                // A blocked swing never hits an intervening player. Reposition and aim again locally.
                if (!b.maneuver && elapsed > 4 && elapsed % 8 < 4 && !step(0, 1))
                    step(0, -1);
                return false;
            }
            if (b.style === "bow") {
                const incoming = incomingThreats(agent, owner).threats;
                if (incoming.some((t) => t.threatened_actor === "guardian" &&
                    t.kind === "melee_approach" &&
                    t.urgency === "high" &&
                    t.expires_tick >= tick)) {
                    ev["interrupted_for"] = "incoming_melee";
                    return complete("bow_interrupted_by_melee");
                }
                if (!ammo())
                    throw new Error("NO_AMMUNITION");
                ev["stage"] = "charge";
                if (!using) {
                    ev["ammunition_before"] = ammo();
                    if (!p.useItemInSlot(slot))
                        throw new Error("USE_REJECTED");
                    using = true;
                    chargeTick = tick;
                }
                else if (tick - chargeTick >= 20) {
                    // All geometry, item, ammunition and authorization checks above run again before release.
                    released = true;
                    p.stopUsingItem();
                    using = false;
                    ev["shots_released"] = 1;
                }
                return false;
            }
            ev["stage"] = "strike";
            if (tick >= nextStrike) {
                // attackEntity bypasses geometry in Bedrock; explicit reach, LOS and first-hit checks above are mandatory.
                if (p.attackEntity(target)) {
                    ev["strikes"] = Number(ev["strikes"]) + 1;
                    // Bedrock can apply wear on the following tick. Permit precisely one
                    // durability decrement; never bless a changed stack or other metadata.
                    if (expected) {
                        const worn = JSON.parse(expected);
                        if (typeof worn.durability === "number" && worn.durability > 1) {
                            worn.durability--;
                            pendingWear = JSON.stringify(worn);
                            wearDeadline = tick + 2;
                        }
                    }
                    verifyItem();
                }
                nextStrike = tick + 10;
            }
            return false;
        },
    };
}
