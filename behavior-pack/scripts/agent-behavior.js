import { system, world } from "@minecraft/server";
import { observeItem } from "./agent-items.js";
import { safeMove, direction } from "./agent-observation.js";
import { assignmentFor } from "./agent-assignment.js";
import { witnessed, holdsShield } from "./agent-perception.js";
import { pointInSight } from "./entity-visual.js";
/** A ward witnessed this recently (5 s) still guides escort and regroup. */
const WARD_MEMORY_TICKS = 100;
/** Longest guarded bow shot, enough for high-circling flying mobs. */
const BOW_RANGE = 24;
/** Beyond this distance an escort routes with native pathfinding. */
const ROUTE_DISTANCE = 8;
/** Within this distance a pursued quarry is in melee reach. */
const MELEE_REACH = 2.6;
/** A pursuit keeps heading for a lost quarry's last witnessed point this long. */
const PURSUIT_MEMORY_TICKS = 20;
/** A step check failure that means "stay inside the leash or arena". */
const OUT_OF_BOUNDS = ["ESCAPE_LEASH_EXCEEDED", "ARENA_EXCEEDED"];
/** Native pathfinding plans reliably only this far; longer routes go in legs. */
const ROUTE_LEG = 10;
/** Consecutive empty plans before a route is abandoned. A fresh spawn can
 * return an empty plan before the pathfinder is ready. */
const ROUTE_ATTEMPTS = 3;
/** The next leg of a route toward goal: at most ROUTE_LEG blocks away. */
export function routeLeg(from, goal) {
    const d = Math.hypot(goal.x - from.x, goal.y - from.y, goal.z - from.z);
    if (d <= ROUTE_LEG)
        return goal;
    const f = ROUTE_LEG / d;
    return {
        x: from.x + (goal.x - from.x) * f,
        y: from.y + (goal.y - from.y) * f,
        z: from.z + (goal.z - from.z) * f,
    };
}
/** Plan a leg toward goal; throws only after repeated empty plans. */
export function planRoute(p, goal, failures, ev) {
    const nav = p.navigateToLocation(routeLeg(p.location, goal), 1);
    if (nav.isFullPath || nav.getPath().length >= 2) {
        ev["full_path"] = nav.isFullPath;
        ev["replans"] = Number(ev["replans"] ?? 0) + 1;
        return 0;
    }
    ev["failed_plans"] = Number(ev["failed_plans"] ?? 0) + 1;
    if (failures + 1 >= ROUTE_ATTEMPTS)
        throw new Error("NO_SAFE_PATH");
    return failures + 1;
}
/** A bounded local feedback loop, never a queued script of unchecked attacks.
 * The character's assignment authorizes every strike and step. */
export function startAssignedBehavior(p, agent, owner, input, result) {
    const b = input.behavior;
    if (!b ||
        !input.guard ||
        ![
            "engage",
            "recover",
            "escort",
            "escape",
            "guard",
            "brace",
            "regroup",
            "search",
            "pursue",
        ].includes(b.kind))
        throw new Error("INVALID_BEHAVIOR");
    const a = assignmentFor(agent, owner);
    if (!a)
        throw new Error("DEFENSE_NOT_AUTHORIZED");
    a.checkActive(b.registration);
    if (b.kind === "brace" && (!input.entity_id || !holdsShield(p)))
        throw new Error("SHIELD_REQUIRED");
    if (b.kind === "engage" &&
        (!input.entity_id ||
            !a.grantsStrike(input.guard, b.registration) ||
            !["melee", "bow"].includes(b.style ?? "")))
        throw new Error("DEFENSE_NOT_AUTHORIZED");
    // Only a hunt guard for the pursued quarry authorizes a pursuit.
    if (b.kind === "pursue" &&
        (!input.entity_id ||
            input.guard.hunt?.registration !== b.registration ||
            input.guard.hunt.quarry_id !== input.entity_id))
        throw new Error("HUNT_NOT_AUTHORIZED");
    // A hunter searches a chosen waypoint inside its arena.
    if (b.kind === "search" && a.kind === "hunt") {
        if (!input.position)
            throw new Error("INVALID_BEHAVIOR");
        a.checkStep(b.registration, input.position);
    }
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
    const watchStart = b.kind === "guard" ? a.observedDamage() : undefined;
    // Movement windows end on anything new: a hit or sighting, or a threat
    // that was not already present when the move began.
    const eventBaseline = a.latestEventTick(), threatAtStart = a.imminentThreat();
    const interruption = () => a.latestEventTick() > eventBaseline
        ? "attack"
        : !threatAtStart && a.imminentThreat()
            ? "threat"
            : undefined;
    const start = system.currentTick, ev = result.evidence;
    ev["behavior"] = b.kind;
    ev["started_tick"] = start;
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
                ? !["food", "healing", "regeneration"].includes(capability ?? "")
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
    let using = false, released = false, chargeTick = 0, nextStrike = start;
    let reactionUntil = 0, nextReaction = start;
    let previousSelfHealth = health();
    let previousHealth;
    let visibilityLostAt;
    // Supplied from the model's observation, never from hidden live coordinates.
    let lastAim = input.position ? { ...input.position } : undefined;
    const initial = { ...p.location };
    // Only a stationary watch or a melee fight blocks; other behaviors move.
    const blocks = b.kind === "guard" ||
        b.kind === "brace" ||
        (b.kind === "engage" && b.style === "melee");
    let shieldUp = false, sprinting = false, quarryLostAt;
    const sprint = (enabled) => {
        if (sprinting === enabled)
            return;
        sprinting = enabled;
        try {
            p.isSprinting = enabled;
        }
        catch {
            sprinting = false;
            /* Walking remains available. */
        }
    };
    let shieldGap;
    const separation = (entity) => Math.hypot(entity.location.x - p.location.x, entity.location.y - p.location.y, entity.location.z - p.location.z);
    const block = (lower = false, hold = false) => {
        const raised = hold && holdsShield(p) ? (p.isSneaking = true) : a.shieldReflex(lower);
        if (raised) {
            sprint(false);
            ev["shield_raised_ticks"] = Number(ev["shield_raised_ticks"] ?? 0) + 1;
        }
        if (raised && !shieldUp)
            ev["shield_raises"] = Number(ev["shield_raises"] ?? 0) + 1;
        shieldUp = raised;
        if (a.kind === "protect" && b.kind === "engage" && b.style === "melee") {
            if (!raised)
                shieldGap = undefined;
            else {
                const tick = system.currentTick;
                const threat = a
                    .threats()
                    .threats.find((t) => t.kind === "melee_approach" &&
                    t.threatened_actor === "guardian" &&
                    t.urgency === "high" &&
                    t.expires_tick >= tick);
                const source = threat && world.getEntity(threat.source_id);
                if (!source?.isValid || !witnessed(p, source))
                    shieldGap = undefined;
                else if (!shieldGap ||
                    shieldGap.source_id !== source.id ||
                    tick - shieldGap.baseline_tick > 10)
                    shieldGap = {
                        source_id: source.id,
                        baseline_tick: tick,
                        initial_distance: separation(source),
                        shield_raised_ticks: 1,
                    };
                else
                    shieldGap.shield_raised_ticks++;
            }
        }
    };
    if (!blocks)
        block(true);
    const cancel = () => {
        if (shieldUp)
            block(true);
        if (using && b.style === "bow" && !released) {
            p.selectedSlotIndex = (slot + 1) % 9;
            ev["cancelled_before_release"] = true;
        }
        if (using)
            p.stopUsingItem();
        using = false;
        if (sprinting) {
            sprinting = false;
            try {
                p.isSprinting = false;
            }
            catch {
                /* An invalid player is not sprinting. */
            }
        }
        p.stopMoving();
    };
    const complete = (outcome) => {
        cancel();
        ev["outcome"] = outcome;
        ev["completed_tick"] = system.currentTick;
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
        effects: p.getEffects().map((e) => ({
            id: e.typeId,
            amplifier: e.amplifier,
            duration: e.duration,
        })),
    };
    let consumedAt;
    let braceDistance;
    const step = (forward, strafe = 0) => {
        // Knockback temporarily removes floor support. Wait within the same bounded
        // behavior instead of treating mid-air geometry as a navigable ground step.
        if (p.isOnGround === false) {
            sprint(false);
            p.stopMoving();
            ev["stage"] = "wait_for_ground";
            return true;
        }
        if (!safeMove(p, forward, strafe)) {
            sprint(false);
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
        a.checkStep(b.registration, {
            x: p.location.x + (d.x * forward + d.z * strafe) * 0.8,
            y: p.location.y,
            z: p.location.z + (d.z * forward - d.x * strafe) * 0.8,
        }, b.kind === "engage" ? input.guard : undefined, b.kind === "regroup");
        return step(forward, strafe);
    };
    // Native pathfinding for routes a straight checked step cannot take. Goals
    // are witnessed or remembered points, and routes stop in water.
    let route, routeFailures = 0;
    const navigate = (goal, tick) => {
        if (p.isInWater === true)
            throw new Error("UNSAFE_PATH");
        if (route &&
            tick - route.tick < 10 &&
            Math.hypot(route.goal.x - goal.x, route.goal.z - goal.z) < 1.5)
            return;
        routeFailures = planRoute(p, goal, routeFailures, ev);
        route = { goal: { ...goal }, tick };
        ev["stage"] = "route";
    };
    let glanceUntil = 0, nextGlance = start + 20, glanceAt, leashLostAt;
    // Step toward the ward on checked ground while keeping the current facing;
    // route around obstacles only when no direct step is safe.
    const returnToWard = (ward, tick) => {
        const d = direction(p.getRotation().y);
        const wx = ward.x - p.location.x, wz = ward.z - p.location.z, length = Math.hypot(wx, wz) || 1;
        if (route ||
            !step((wx * d.x + wz * d.z) / length, (wx * d.z - wz * d.x) / length))
            navigate(ward, tick);
    };
    // Jev chooses the maneuver; native code only tests the chosen condition.
    const react = (tick) => {
        if (!b.maneuver)
            return "idle";
        const threat = a
            .threats()
            .threats.find((t) => t.threatened_actor === "guardian" &&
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
        let stepped;
        try {
            stepped = protectedStep(forward, strafe);
        }
        catch (e) {
            // A dodge that would leave the leash is skipped; the fight continues.
            if (!(e instanceof Error) || !OUT_OF_BOUNDS.includes(e.message))
                throw e;
            ev["defensive_blocked"] = true;
            return "idle";
        }
        if (!stepped) {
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
            a.checkActive(b.registration);
            const currentHealth = health();
            ev["observed_health_lost"] =
                Number(ev["observed_health_lost"]) +
                    Math.max(0, previousSelfHealth - currentHealth);
            previousSelfHealth = currentHealth;
            if (b.kind === "brace") {
                if (!holdsShield(p))
                    throw new Error("SHIELD_REQUIRED");
                const threat = world.getEntity(input.entity_id);
                if (!threat?.isValid || !witnessed(p, threat))
                    return complete("shield_threat_lost");
                p.stopMoving();
                p.lookAtLocation(threat.getHeadLocation());
                block(false, true);
                ev["stage"] = "shield_hold";
                ev["shield_hold_ticks"] = elapsed;
                const distance = Math.hypot(threat.location.x - p.location.x, threat.location.y - p.location.y, threat.location.z - p.location.z);
                braceDistance ?? (braceDistance = distance);
                ev["observed_separation_gain"] = Math.max(0, distance - braceDistance);
                // Readback proves separation, never its cause: no scripted impulse or damage.
                if (elapsed >= 5 && distance >= braceDistance + 1)
                    return complete("shield_spacing_observed");
                if (elapsed >= 20)
                    return complete("shield_hold_complete");
                return false;
            }
            if (b.kind === "guard") {
                if (elapsed >= 70)
                    return complete("threat_watch_complete");
                // Aim while waiting, then preserve the current movement frame for the burst.
                if (tick >= reactionUntil)
                    a.track(true);
                ev["stage"] = "watch_threats";
                block();
                const response = react(tick);
                if (response === "blocked")
                    return complete("defensive_route_blocked");
                if (response === "moving")
                    return false;
                p.stopMoving();
                if (ev["threat_triggers"])
                    return complete("threat_response_complete");
                const damage = a.observedDamage();
                if (damage &&
                    watchStart &&
                    (damage.others > watchStart.others || damage.self > watchStart.self))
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
                    consumedAt ?? (consumedAt = tick);
                    const effects = p.getEffects().map((e) => ({
                        id: e.typeId,
                        amplifier: e.amplifier,
                        duration: e.duration,
                    }));
                    if (before.type === "minecraft:golden_apple") {
                        const verified = ["absorption", "regeneration"].every((id) => effects.some((e) => e.id.replace("minecraft:", "") === id && e.duration > 0));
                        ev["recovery_effects_verified"] = verified;
                        if (!verified && tick - consumedAt < 5)
                            return false;
                    }
                    ev["before"] = before;
                    ev["after"] = {
                        health: health(),
                        hunger: hunger(),
                        count: item?.amount ?? 0,
                        type: item?.typeId,
                        effects,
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
                // Anything new needs a fresh decision, not the rest of this window.
                const cause = interruption();
                if (cause)
                    return complete(`${b.kind}_interrupted_by_${cause}`);
                let ward;
                try {
                    const target = a.target(b.registration);
                    ward = { position: target.location, head: target.getHeadLocation() };
                }
                catch (e) {
                    if (!(e instanceof Error) || e.message !== "TARGET_NOT_VISIBLE")
                        throw e;
                    // A routed walk faces along its path, and a guardian facing an
                    // attacker glances back only now and then: keep the last witnessed point.
                    const known = a.lastSeen(b.registration);
                    if (!route && known.age_ticks > WARD_MEMORY_TICKS)
                        throw e;
                    ward = known;
                }
                const distance = Math.hypot(p.location.x - ward.position.x, p.location.y - ward.position.y, p.location.z - ward.position.z);
                ev["remaining_distance"] = distance;
                if (distance <= Math.min(8, Math.max(2, b.follow_distance ?? 3)))
                    return complete(`${b.kind}_distance_reached`);
                if (elapsed >= (route ? 40 : 20))
                    return complete(`${b.kind}_window_complete`);
                // Regroup steps must each reduce separation; only a blocked regroup routes.
                if (route || (b.kind === "escort" && distance > ROUTE_DISTANCE)) {
                    if (elapsed > 2 || route)
                        navigate(ward.position, tick);
                    return false;
                }
                ev["stage"] = "approach";
                p.lookAtLocation(ward.head);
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
                if (elapsed > 2 &&
                    !approach(1, 0) &&
                    !approach(0, 1) &&
                    !approach(0, -1))
                    navigate(ward.position, tick);
                return false;
            }
            if (b.kind === "search") {
                const cause = interruption();
                if (cause)
                    return complete(`search_interrupted_by_${cause}`);
                if (a.sighted(b.registration) && elapsed > 0)
                    return complete(a.kind === "hunt" ? "quarry_sighted" : "ward_reacquired");
                // A guardian walks to where its ward was last seen; a hunter to
                // its chosen waypoint.
                const goal = input.position ?? a.lastSeen(b.registration).position;
                const distance = Math.hypot(p.location.x - goal.x, p.location.y - goal.y, p.location.z - goal.z);
                ev["remaining_distance"] = distance;
                if (distance <= Math.max(2, b.follow_distance ?? 3))
                    return complete("search_point_reached");
                if (elapsed >= 100)
                    return complete("search_window_complete");
                navigate(goal, tick);
                return false;
            }
            if (b.kind === "pursue") {
                // Anything new needs a fresh decision, not the rest of this window.
                const cause = interruption();
                if (cause)
                    return complete(`pursue_interrupted_by_${cause}`);
                const target = world.getEntity(input.entity_id);
                if (!target?.isValid)
                    return complete("target_unavailable");
                let goal, head;
                try {
                    a.authorizeStrike(input.guard, input.entity_id);
                    head = target.getHeadLocation();
                    goal = { ...target.location };
                    lastAim = { ...head };
                    quarryLostAt = undefined;
                }
                catch (e) {
                    const reason = e instanceof Error ? e.message : String(e);
                    if (!a.isVisibilityFailure(reason))
                        throw e;
                    // Keep heading for where the quarry was last witnessed, briefly.
                    quarryLostAt ?? (quarryLostAt = tick);
                    if (!lastAim || tick - quarryLostAt >= PURSUIT_MEMORY_TICKS)
                        return complete("quarry_lost");
                    goal = { ...lastAim, y: lastAim.y - 1.6 };
                }
                try {
                    a.checkStep(b.registration, p.location);
                }
                catch (e) {
                    if (e instanceof Error && OUT_OF_BOUNDS.includes(e.message))
                        return complete("arena_edge");
                    throw e;
                }
                const distance = Math.hypot(p.location.x - goal.x, p.location.y - goal.y, p.location.z - goal.z);
                ev["remaining_distance"] = distance;
                if (head && distance <= MELEE_REACH)
                    return complete("quarry_in_reach");
                if (elapsed >= 40)
                    return complete("pursue_window_complete");
                if (!sprinting) {
                    sprinting = true;
                    try {
                        p.isSprinting = true;
                    }
                    catch {
                        /* Walking pursuit still closes in. */
                    }
                }
                if (route || distance > ROUTE_DISTANCE) {
                    navigate(goal, tick);
                    return false;
                }
                ev["stage"] = "approach";
                p.lookAtLocation(head ?? { ...goal, y: goal.y + 1.6 });
                const forward = () => {
                    try {
                        return protectedStep(1, 0);
                    }
                    catch (e) {
                        if (e instanceof Error && OUT_OF_BOUNDS.includes(e.message))
                            return false;
                        throw e;
                    }
                };
                if (!forward())
                    navigate(goal, tick);
                return false;
            }
            // A measured gap is an opportunity, not proof of shield-caused knockback.
            // Check before lowering the shield for pursuit; no attacks occur here.
            if (shieldGap && shieldUp && holdsShield(p)) {
                const source = world.getEntity(shieldGap.source_id);
                if (source?.isValid &&
                    witnessed(p, source) &&
                    tick - shieldGap.baseline_tick <= 10) {
                    const distance = separation(source);
                    if (distance > 3 && distance - shieldGap.initial_distance >= 1) {
                        ev["shield_gap"] = {
                            ...shieldGap,
                            observed_tick: tick,
                            distance,
                            separation_gain: distance - shieldGap.initial_distance,
                        };
                        return complete("shield_gap_reconsider");
                    }
                }
                else
                    shieldGap = undefined;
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
            // A long fight faces away from the ward. Glance back briefly, without
            // moving or striking, so ward sight stays fresh for authorization.
            if (!using && tick >= glanceUntil && tick >= nextGlance) {
                glanceAt = a.glance(input.guard);
                if (glanceAt) {
                    glanceUntil = tick + 4;
                    nextGlance = tick + 30;
                    ev["ward_glances"] = Number(ev["ward_glances"] ?? 0) + 1;
                }
            }
            if (tick < glanceUntil && glanceAt) {
                ev["stage"] = "glance_ward";
                block(true);
                sprint(false);
                p.stopMoving();
                p.lookAtLocation(glanceAt);
                a.track(false);
                if (!a.glance(input.guard))
                    glanceUntil = tick;
                return false;
            }
            // No walking or attacks during reacquisition. A chosen engagement may
            // aim at cached evidence, but full authorization must pass again first.
            try {
                a.authorizeStrike(input.guard, input.entity_id);
            }
            catch (e) {
                const reason = e instanceof Error ? e.message : String(e);
                if (reason === "DEFENSE_LEASH_EXCEEDED") {
                    // Knockback or a chase carried the guardian past the leash. Back
                    // toward the ward facing the target, never striking until the leash
                    // allows it again, instead of abandoning the fight.
                    ev["stage"] = "return_to_leash";
                    block(true);
                    sprint(false);
                    leashLostAt ?? (leashLostAt = tick);
                    if (using)
                        cancel();
                    if (tick - leashLostAt >= 40 || elapsed >= 70)
                        throw e;
                    if (lastAim)
                        p.lookAtLocation(lastAim);
                    returnToWard(a.lastSeen(b.registration).position, tick);
                    return false;
                }
                if (!a.isVisibilityFailure(reason))
                    throw e;
                ev["visibility_failure"] = reason;
                ev["stage"] = "reacquire";
                block(true);
                visibilityLostAt ?? (visibilityLostAt = tick);
                cancel();
                // Cancelling a charged bow changes slots to prevent accidental release.
                p.selectedSlotIndex = slot;
                if (tick - visibilityLostAt >= 20 || elapsed >= 70)
                    throw e;
                if ((reason === "DEFENSE_ATTACKER_NOT_VISIBLE" ||
                    reason === "HUNT_TARGET_NOT_VISIBLE") &&
                    lastAim)
                    p.lookAtLocation(lastAim);
                else
                    a.track(true);
                return false;
            }
            if (leashLostAt !== undefined) {
                ev["leash_returns"] = Number(ev["leash_returns"] ?? 0) + 1;
                leashLostAt = undefined;
                route = undefined;
                p.stopMoving();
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
            const urgent = distance > 3 && elapsed >= 8
                ? a.wardAttackerSince?.(eventBaseline, input.entity_id)
                : undefined;
            if (urgent) {
                ev["reconsider_for_attacker"] = urgent;
                return complete("ward_attacker_changed");
            }
            const range = b.style === "bow" ? BOW_RANGE : 3;
            const aimed = p.getEntitiesFromViewDirection({ maxDistance: range })[0]?.entity.id ===
                target.id;
            const response = react(tick);
            if (response !== "idle")
                sprint(false);
            if (response === "blocked")
                return complete("defensive_route_blocked");
            if (response === "moving")
                return false;
            // A flying attacker cannot be walked to: hold position facing it, shield
            // up, and strike the moment it swoops into reach.
            if (b.style === "melee" &&
                distance > 2.6 &&
                target.isOnGround === false &&
                end.y > eye.y + 0.5) {
                ev["stage"] = "await_swoop";
                sprint(false);
                p.stopMoving();
                route = undefined;
                block();
                return false;
            }
            if (b.style === "melee" && distance > 2.6) {
                ev["stage"] = "approach";
                block(true);
                sprint(distance > 4 &&
                    p.isOnGround !== false &&
                    p.isInWater !== true &&
                    hunger() > 6);
                if (sprinting)
                    ev["sprint_ticks"] = Number(ev["sprint_ticks"] ?? 0) + 1;
                if (b.maneuver) {
                    let stepped;
                    try {
                        stepped = protectedStep(1, 0);
                    }
                    catch (e) {
                        // Closing on an attacker within reach is not pursuit.
                        if (!(e instanceof Error) || e.message !== "ESCAPE_LEASH_EXCEEDED")
                            throw e;
                        stepped = step(1);
                    }
                    if (!stepped) {
                        ev["defensive_blocked"] = true;
                        return complete("defensive_route_blocked");
                    }
                }
                else if (route || (!step(1) && !step(0, 1) && !step(0, -1)))
                    navigate(target.location, tick);
                return false;
            }
            p.stopMoving();
            sprint(false);
            route = undefined;
            if (!aimed || distance > range || !pointInSight(p.dimension, eye, end)) {
                ev["stage"] = "aim";
                if (b.style === "melee")
                    block();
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
                const incoming = a.threats().threats;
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
            // Hold the shield up between strikes; drop it only on the strike tick.
            block(tick >= nextStrike);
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
