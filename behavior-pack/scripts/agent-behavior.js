import { system, world } from "@minecraft/server";
import { observeItem } from "./agent-items.js";
import { safeMove } from "./agent-observation.js";
import { checkDefense, checkProtectionActive, checkProtectionStep, protectionTarget, isDefenseVisibilityFailure, trackProtection, witnessed, } from "./agent-protection.js";
import { pointInSight } from "./entity-visual.js";
/** A bounded local feedback loop, never a queued script of unchecked attacks. */
export function startProtectionBehavior(p, agent, owner, input, result) {
    const b = input.behavior;
    if (!b ||
        !input.guard ||
        !["engage", "recover", "escort", "escape"].includes(b.kind))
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
    const consumes = b.kind === "recover" || (b.kind === "escape" && !!input.guard.item);
    const start = system.currentTick, ev = result.evidence;
    ev["behavior"] = b.kind;
    ev["stage"] = "equip";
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
    return {
        cancel,
        check: () => {
            const tick = system.currentTick, elapsed = tick - start;
            // Ownership and expiry apply to every behavior. Self-recovery needs no
            // target coordinates; combat still uses the full checkDefense below.
            checkProtectionActive(agent, owner, b.registration);
            if (b.kind === "escape" && elapsed < 20) {
                ev["stage"] = "escape";
                const forward = b.escape_direction === "backward" ? -1 : 0;
                const strafe = b.escape_direction === "left"
                    ? -1
                    : b.escape_direction === "right"
                        ? 1
                        : 0;
                const yaw = (p.getRotation().y * Math.PI) / 180;
                checkProtectionStep(agent, owner, b.registration, {
                    x: p.location.x +
                        (-Math.sin(yaw) * forward + Math.cos(yaw) * strafe) * 0.8,
                    y: p.location.y,
                    z: p.location.z +
                        (Math.cos(yaw) * forward + Math.sin(yaw) * strafe) * 0.8,
                });
                const grounded = p.isOnGround !== false;
                if (!step(forward, strafe))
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
            if (b.kind === "escort") {
                const target = protectionTarget(agent, owner, b.registration);
                const distance = Math.hypot(p.location.x - target.location.x, p.location.z - target.location.z);
                ev["remaining_distance"] = distance;
                if (distance <= Math.min(8, Math.max(2, b.follow_distance ?? 3)))
                    return complete("escort_distance_reached");
                if (elapsed >= 20)
                    return complete("escort_window_complete");
                ev["stage"] = "approach";
                p.lookAtLocation(target.getHeadLocation());
                if (elapsed > 2 && !step(1)) {
                    if (!step(0, 1) && !step(0, -1))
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
            if (b.style === "melee" && distance > 2.6) {
                ev["stage"] = "approach";
                if (!step(1) && !step(0, 1) && !step(0, -1))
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
                if (elapsed > 4 && elapsed % 8 < 4 && !step(0, 1))
                    step(0, -1);
                return false;
            }
            if (b.style === "bow") {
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
